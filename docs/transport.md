# Merkur Transport

This document explains how a browser or native terminal client reaches a remote machine through Merkur: the
three parties involved, the one rule that shapes everything else, how a session is set up and
authenticated, how a connection survives a network change, what the relay in the middle can and
cannot see, how a direct path is found through NAT, and what travels on each logical channel.
Display encoding has its own reference, [`docs/display-invariants.md`](display-invariants.md);
the trust model has [`docs/security.md`](./security.md).

- [Overview](#overview)
- [Native Client Adapter](#native-client-adapter)
- [Daemon Control Plane](#daemon-control-plane)
- [Session Establishment](#session-establishment)
- [Browser Transport States](#browser-transport-states)
- [Edge Relay](#edge-relay)
- [Direct-Path Candidates](#direct-path-candidates)
- [STUN Responder](#stun-responder)
- [Tunnel Sessions](#tunnel-sessions)
- [Logical Channels](#logical-channels)
- [Input Records](#input-records)
- [Display Codec, Compression, And Recovery](#display-codec-compression-and-recovery)
- [Security And Correctness Invariants](#security-and-correctness-invariants)

## Overview

Three parties take part in every session:

- The **client** is the SolidJS browser app or `merkur-tui`. Browser main owns the UI and input;
  workers own transport, the terminal grid and telemetry. Native input, the viewer and ANSI
  composition live on the UI reactor, with transport on a separate reactor.
- The **server** (`apps/server`) owns accounts, devices, presence, and the issuance of
  short-lived session capabilities. It talks to clients over HTTPS and server-sent events, and
  to each daemon over one persistent authenticated WebSocket.
- The **daemon** runs on the machine that owns the terminal. A Bun process handles setup and
  orchestration; the Rust **dataplane** (`apps/daemon/dataplane`) owns the PTY, the encryption,
  and every latency-sensitive byte.

The invariant: **the server is never in the terminal hot path.** Keystrokes, display frames,
acknowledgements, repair, and forward error correction flow between client and dataplane only.
The server coordinates who may talk to whom and then steps aside.

Terminal traffic takes one of two routes. The default is the **edge** (`apps/edge`), Merkur's
blind relay: a WebTransport server that pairs a client connection with a daemon connection by
a rendezvous id and splices bytes between them. The optional route is a **direct path**, a
WebTransport connection from the client straight to the daemon, dialled when the daemon can
advertise a reachable address. Either way the terminal bytes are encrypted end to
end between client and dataplane with a Noise session keyed by ML-KEM-1024.

```text
 client ───HTTPS/SSE──▶ server ◀──WSS control link── daemon (Bun)
    │                                                     │
    │  WebTransport                            WebTransport│
    ▼                                                     ▼
  edge (blind relay) ◀════ sealed terminal frames ════▶ dataplane (Rust)
    ▲                                                     ▲
    └──────── optional direct WebTransport path ──────────┘
```

| Party | Sees | Never sees |
| --- | --- | --- |
| Server | Accounts, devices, presence, session allocation, the capability it signs | Terminal bytes, display ACKs, Noise keys |
| Edge | Rendezvous id, role, daemon id and attach ticket from the routing preface; lane, size and timing of frames; the plaintext signaling channel `0x00` and the data-attachment handshake on `0x06` | Terminal plaintext, the ML-KEM shared secret, any reusable key, the daemon identity seed |
| Dataplane and client | Everything | |

Channel `0x00` is plaintext by design: capabilities, delegation certificates, ML-KEM public keys
and ciphertexts, signatures, and Noise handshake messages are readable there, and none of them
unlocks anything on its own. Merkur provides no traffic-analysis resistance, and because the
server serves the browser application, a compromised server origin can replace the client.

## Native Client Adapter

`packages/merkur-client` owns a sans-IO session and viewer. Its host supplies monotonic time,
entropy, received bytes and readiness; its actions request HTTPS, carrier operations, sealed
writes and presentation. `packages/merkur-client-native` executes those actions using Tokio,
reqwest with rustls/ring, and WebTransport. `apps/tui` owns the host terminal and feeds the same
input records and display grants that the daemon accepts from a browser.

The native client uses the existing `browser` wire role and a root-signed account delegation.
It sends its canonical account `Origin` on account requests and WebTransport connections;
it does not synthesize browser fetch-metadata headers. Refresh uses the same
`__Host-merkur_refresh` cookie contract, carried by the native account adapter and stored through the platform's
credential custody. Certificate hashes from the issued edge coordinates pin the carrier, and
each renewal's answer replaces them.
Device kind and platform labels identify it as Merkur TUI in the account's session list;
those labels grant no authorization.

The native adapter owns its direct UDP bindings. `packages/merkur-traversal` shares discovery,
authenticated peer checks, egress resolution and router leases with the dataplane. The adapter
keeps one wildcard UDP socket and stable port per address family for STUN, checks and QUIC.
The native wrapper clears Quinn's source-address override so the kernel selects the source
and interface for every actual send under current route and VPN policy. Interface metadata
supplies router-lease and pinhole context; a wildcard address is never advertised as a candidate.
Quinn is the only reader; its socket wrapper diverts discovery and check packets while preserving
QUIC receive batches. A direct dial selects its certificate pins per connection, so concurrent
dials on a binding cannot change each other's trust policy.

Mapping and pinhole maintenance uses the concrete local address recorded with an actual STUN
response. Its router-control sockets use that explicit egress context; an advertised mapping
also requires observer evidence for that source. The wildcard data socket supplies no address
evidence of its own.

After session authentication, the native client requests discovery credentials from
`POST /api/sessions/stun`. The server registers that credential's observation-verification key
with the exact daemon session over the acknowledged control link before answering the client.
The registration names the committed rebind counter and a reserved discovery generation.
Later candidate snapshots may advance above that floor using the same unexpired credential;
an exact repeated registration keeps its original deadline.

Only the requester integrity key goes to the native client. Its STUN requests ask explicitly for
a responder-authenticated observation receipt; ordinary daemon discovery retains its packet
shape. A receipt proves the public address the observer received, not peer reachability.
Its observer field identifies the responder's bound socket, which may have a wildcard address;
the request transaction separately requires a reply from the exact addressed observer endpoint.

The native client publishes authenticated socket-candidate snapshots on signaling. The daemon
checks their receipts before sending toward a claimed public client address and returns an
authenticated direct offer. Both endpoints install directional check contexts before checking
the exact candidate tuples. A verified incoming request can reveal a peer-facing translated
port; it remains provisional until an outbound round trip succeeds. The native client dials
QUIC from the binding that completed that check, then performs the same certificate-pinned,
session-key direct upgrade as a browser. Mapping or filtering classifications do not admit a
carrier. LAN checks start at the native client; the daemon does not proactively probe a list of
claimed private client addresses.

The daemon retains destination-dependent mapping observations for native checks separately
from its browser-dialable candidates. A peer-facing port learned by a verified check can be
used directly; an observer's mapped port alone cannot establish that a destination-dependent
mapping is reachable. If no pair completes, the relay continues carrying the session.

Native discovery and checks run beside the relay. A mapping lease or IPv6 pinhole extends the
candidate set without blocking terminal establishment. A network generation owns gathering and
checks; a committed rebind replaces the check keys and contexts. Revocation closes the context's
send authority synchronously before task cancellation, so a pending sender cannot leak a stale
check or reply across retirement. A live carrier retains its binding and router lease until
retirement. Credential expiry revokes native checks and queued check work without closing an
admitted carrier or its mapping maintenance. Closing the session cancels discovery/check work
immediately and releases the owner's bindings; remaining carrier references govern lease lifetime.
Daemon check work ends at the discovery credential's deadline without closing an
admitted provider. Completed discovery/check work, a failed credential request or an empty binding
open retries under the session's recovery backoff while direct demand persists. A working direct
carrier needs no idle credential refresh; losing it renews discovery demand even if the route and
session keys have not changed. Native traversal does not add candidate-publication messages or
peer checks to the browser adapter: its manifest, punch, router-admission and constructor rules
below remain the browser's direct-path policy.

OS route and interface notifications are recovery hints. The interface watcher discards its initial
address snapshot, ignores loopback and link-local churn and coalesces a path-change burst. A hint can
start an authenticated probe and candidate race. Observer and peer destinations may use different
routes and source addresses on the same socket; only actual STUN receipts and completed peer checks
establish their translated tuples. Route hints cancel stale discovery and check work and regather
as needed; a working provider stays until transport failure or migration evidence decides its
fate. The session's
recovery and rebind rules remain the authority. Browser-only Chromium endpoint admission and
local-network permission handling stay in the browser adapter.

The native machine list reads `GET /api/devices/events` on its transport reactor. It retains
the exact event cursor across stream reconnection, accepts a resume only for that cursor and
marks presence unavailable while the stream is disconnected. Account-session revocation uses
that same authenticated event stream to retire native terminal sessions.

## Daemon Control Plane

The control plane exists so the server can tell a daemon "a browser wants a session" and know
whether that daemon is alive. It carries registration, liveness, lease renewal, presence
ownership, and session commands. It never carries terminal bytes.

### Authentication and registration

The daemon connects to `/api/daemon/control` on its configured `server_origin`. The WebSocket
upgrade carries the persistent `daemonId` in `x-merkur-daemon-id`, the release identifier in
`x-merkur-version`, and an optional `x-merkur-resume-presence`. The server answers with an
`auth_challenge` holding a fresh nonce. The dataplane signs it with both halves of the linked
composite identity, ML-DSA-87 plus a hardware-resident P-256 key, binding the public control URL
and every upgrade header. The server gives that proof 5 s. No presence and no command authority
exist before it lands. `wss://` is mandatory outside explicit loopback development. The exact
proof and replay rules are in [`security.md`](./security.md#daemon-management-proofs).

| Direction | Message | Meaning |
| --- | --- | --- |
| server to daemon | `auth_challenge` | Fresh nonce to sign |
| daemon to server | `auth_proof` | Composite signature over nonce, URL and upgrade metadata |
| server to daemon | `registered` | Presence claimed; carries the current revocation generation, the edge attach ticket, every registered edge's URL and certificate hashes, and whether the account has opted in to performance reporting |
| server to daemon | `lease` | Answer to each lease renewal; carries the revocation-generation bound, a fresh STUN ticket, a fresh edge attach ticket and the registered edges again |
| server to daemon | `revocation` | The user's revocation generation moved |
| server to daemon | `telemetry` | Whether the account's performance-reporting consent is on changed ([`observability.md`](./observability.md#consent)) |
| server to daemon | `session_start` | Authenticated control offer for one session |
| server to daemon | `session_cancel` | Withdraw a pending session |
| server to daemon | `delegation_revoke` | Signed statement revoking one browser delegation |
| server to daemon | `superseded` | A newer connection for the same `daemonId` took over |
| daemon to server | `command_ack` | The only daemon-originated message; every command has a unique `commandId` |

The server tracks sockets by an ephemeral `connectionId`; logical ownership and cryptographic
identity always use `daemonId`. The presence record in Redis holds `daemonId`, `userId`,
`ownerInstanceId`, `connectionId`, `presenceId`, `claimSeq`, `state` (`online`, `silent`, or
`suspended`), `zone`, and `updatedAt`. A newer connection supersedes the older one, and a stale
presence fence can neither dispatch nor complete a command.

### Liveness, lease, and teardown

Liveness is not a message. The daemon sends a WebSocket ping frame on a fixed cadence and the
server observes it at the transport layer, with no parse and no Redis round trip. The cadences
are defined in `apps/server/src/services/daemon-control-service.ts`:

| Event | Value | Effect |
| --- | --- | --- |
| Ping interval | 2 s | Daemon sends a WebSocket ping |
| Silent after | 5 s without a ping | Presence marked `silent`; the browser shows the device down; the lease is untouched; the next ping clears it |
| Carrier torn down | 15 s without a ping | Connection closed; the daemon reconnects and re-registers |
| Lease renewal | every 20 s | One batched Redis round trip per server instance, answered with `lease` |
| Lease TTL | 60 s | Held through a reconnect so live sessions survive a blip |
| Shutdown close code | `4004` | Deliberate stop; lease and sessions released at once |

A daemon that is deliberately stopping closes with code `4004` because its PTYs went with the
process. Every other close is a lost carrier whose lease is held through the grace window, and
the daemon reconnects with exponential backoff and full jitter. Two teardowns are named by the
daemon instead of inferred from a missed pong. **Process suspension**: overshoot of the ping
sleep beyond `SUSPENSION_GAP_THRESHOLD_MS` (5 s) can only mean the process was not running, so
the carrier is retired at once as `suspended` and the reconnect skips the backoff ladder.
**OS network path change**: the dataplane publishes one coalesced edge per transition that could
change the published candidate set, and the daemon reconnects on the ordinary ladder.
When a path change arrives during backoff, it wakes the pending retry immediately. That
attempt retains the ladder's position, so another failure still backs off normally; the
consumed edge cannot tear down the new carrier.

The daemon's control-health states are `starting`, `connecting`, `registering`, `registered`,
`backoff`, and terminal `superseded`; dataplane-health states are `starting`, `ready`, `down`,
and `fatal`. Aggregate readiness is `registered` plus `ready`.

### Device-list events

The browser's device list is fed by one SSE stream per open list, `GET /api/devices/events`,
carrying one absolute `delta` frame per change under a cursor `<epoch>:<seq>` that is also sent
as `x-merkur-device-events-since`; a matching cursor is answered with a zero-byte `resume`,
anything else with a snapshot. Row edits (a rename, an unlink, a daemon reporting a build the row
does not hold) commit a `devices` resync to the notification outbox in the same transaction;
publishing it advances the cursor, so open lists and cached cursors reload a snapshot rather than
resume. A keep-alive every `DEVICE_EVENTS_KEEPALIVE_MS` (15 s) lets the
browser condemn a half-open stream (`packages/shared/src/device-events.ts`), and a row shows live
presence only while its stream is live. The stream is fetched and read in the event-stream worker
(`apps/web/src/event-stream-worker.ts`), never on the main thread: iOS WebKit holds a streamed
body's queued chunks while the reading thread is busy, which after a sign-in left the opening
frame undelivered until the next keep-alive.

## Session Establishment

Session establishment turns "this browser, holding this delegation, wants this daemon" into a
Noise session between browser and dataplane, with the server vouching for both sides once and
then leaving the path. The whole exchange after issuance is three flights.

1. The browser unlocks the browser's 30-day delegation from its profile-local vault while the
   crypto runtime initialises. It creates a fresh 32-byte nonce and a one-use ML-KEM-1024 keypair
   and requests a session over authenticated HTTPS with the delegation id, a new issuance id and
   the session's purpose: `terminal` for the browser and the terminal client, `tunnel` for the
   local agent's flows (see Tunnel Sessions).
2. The server checks that the delegation is active, checks account ownership and the user-root
   daemon binding, resolves the daemon's composite identity, prepares a durable issuance, and
   selects one healthy edge replica.
3. The server dispatches a uniquely identified `session_start` to the daemon's owning replica,
   through fenced Redis pub/sub when the owner is another instance. The offer binds user, browser
   delegation, browser, session, purpose, browser nonce, and the one-use ML-KEM public key. The daemon
   acknowledges only after the dataplane admits the command to its bounded queue; a rejection or
   an acknowledgement timeout fails the request closed.
4. The server returns the edge coordinates, the daemon's public identity and user-root binding,
   the rendezvous/session id, and a short-lived ML-DSA-87 capability with canonical payload
   `{u,g,b,d,s,k,q,iat,e}`. `g` fixes the delegation, `k` fixes the daemon identity, and `q`
   fixes the exact browser nonce and ML-KEM public key. It names no browser address: the daemon
   learns that from the edge (see The browser's address).
5. Browser and daemon each dial the edge and present the rendezvous id and their role. The edge
   pairs the two sessions and reads only the routing preface. Neither waits for a handshake
   there: the browser's lanes are held open while the server answers (see
   [Lanes and counterpart replacement](#lanes-and-counterpart-replacement)), and the daemon keeps
   one standby connection per lane at every edge the lease lists, restated under each lease's
   ticket, which the session's tunnel preface claims (`edge_tunnel::keep_standby`; the edge side
   is in [`apps/edge/README.md`](../apps/edge/README.md#routing-preface)). A claim counts once the
   edge's first lifecycle record answers it; a standby whose edge restarted or changed identity
   cannot answer, its claim fails and the lane dials afresh. A lease naming other certificate
   hashes for an edge retires the standbys pinned to the old ones.
6. **Flight 1.** The browser signs the complete capability/session/KEM request transcript with its
   delegate ML-DSA-87 key. `session_auth` carries the capability, session, nonce,
   one-use ML-KEM public key, root-signed delegation certificate, delegate signature, and Noise
   message 1. The daemon matches the tuple against the control offer, verifies the capability
   including `g`, `k`, and `q`, the user-root daemon binding, the fixed-30-day delegation
   certificate, its local revocation tombstones, and the delegate signature, claims `q` against
   replay, and encapsulates once with fresh entropy.
7. **Flight 2.** `session_ready` carries a fresh daemon nonce, the ML-KEM ciphertext, the next
   input sequence, Noise message 2, and two signatures over the complete request/response
   transcript: `daemon_signature` (ML-DSA-87) and `p256_signature` (canonical low-S P-256). A
   bounded signing worker owns the hardware call and never touches input or display work. The
   transcript includes a digest of the verified delegation proof, so the signatures and the key
   derivation bind the authorization chain. The browser requires both signatures before it
   decapsulates.
8. Both ends run HKDF-SHA-512 over the ML-KEM shared secret, salted with the signed response
   transcript and the daemon's ML-DSA signature, which yields the Noise PSK. The direct-upgrade
   key and the rebind secret come from a second HKDF that also mixes in the Noise chaining-key
   checkpoint after message 2. **Flight 3** is Noise
   message 3 of `Noise_XXpsk3_25519_ChaChaPoly_SHA512`. The prologue binds the session id, the
   canonical `daemonId`, and the request transcript hash. Terminal channels open only after Noise
   is established.

The handshake is fused into the flights above because the browser cannot bind a response it has
not yet received; an unfused Noise handshake would cost two more round trips.

### Issuance records

The HTTP routes handle schemas, authentication, trusted-proxy IP resolution, status mapping,
and the timing header. `apps/server/src/services/session-service.ts` owns request, renewal,
cancellation, and account revocation. Request and renewal resolve the linked daemon through
one identity boundary, matching its binding to the account, daemon id, and composite public-key
commitment before signing or changing issuance state. The HTTP timing header includes stage
timings only after same-user presence is established or a durable issuance succeeds.

The first connect creates a durable issuance record coordinated by
`apps/server/src/services/session-issuance-service.ts`. Its contracts live in
`apps/server/src/services/session-issuance-contract.ts`; atomic Redis scripts, leases and
subscriptions belong to `apps/server/src/services/session-issuance-store.ts`; exact record
shapes and decoding belong to `apps/server/src/services/session-issuance-codec.ts`:

| State | Meaning |
| --- | --- |
| `allocating` | Session requested; predecessor and delegation checks running |
| `prepared` | Durable session and edge selection written; `session_start` dispatched |
| `committed` | Daemon acknowledged; capability returned to the browser |
| `superseded` | A successor with the same user/delegation/daemon/browser lineage and a different `q` atomically replaced it |
| `cancelled` | Issuance withdrawn; the daemon cancels it only if Noise has not completed |
| `expired` | Capability lifetime ran out |

Creating an issuance installs its initial record and first owner lease in one atomic Redis
script. Existing records still acquire and re-read under the lease before dispatch, so
concurrent requests cannot deliver the same session command twice. Every commit remains
fenced by that owner and the exact stored record. Preparation and durable replay both require
the response's session, daemon, account, and daemon-binding identity commitment to match the
record. Terminal records retain identity without prepared credentials. Records have one exact
shape per state and no schema-version field; stored records are discarded when that shape
changes.

An expired capability, a verified rebind refusal or an absent counterpart ends its attempt
before fresh issuance rotates everything: new issuance id, session id, nonce, ML-KEM keypair, capability,
delegation proof, and Noise handshake. A carrier loss inside the rebind window keeps the issuance
and session id and re-authenticates against the daemon's retained tunnel (see Browser Transport
States). The server returns a relative `sessionTokenExpiresInMs` beside the absolute expiry, and
the browser snapshots only the relative value into its monotonic clock, minus the HTTPS round
trip and a 1 s safety margin, so a borrowed phone's wall clock is never trusted.

Only an authenticated source ends a session. `auth_failed` is unsigned, so anyone on the path
can send it: during authentication it ends that attempt, whose issuance is spent, and recovery
requests a fresh one; once the daemon has authenticated it is ignored. A `session_ready` is
verified against the attempt before the attempt is consumed, so one that does not verify leaves
the attempt waiting for the daemon's own. A final HTTP 401 or 403 from issuance or renewal, after
the account's one access-token refresh attempt, terminates authorization: queued input is wiped
and all incumbent and candidate carriers retire. Transport closure and HTTP availability failures
do not establish revocation and retain their ordinary recovery behavior.

Issuance ownership and cancellation obligations are separate on the browser main thread.
Each failed attempt, explicit owner cancellation, or worker failure abandons only its exact
unfinished issuance; online and visibility events retry existing cancellation obligations without
creating any. An unknown HTTP outcome remains cancellable by issuance id. A successful worker connection releases its
issuance from that bookkeeping. The daemon serializes cancellation with Noise completion: a
matching peer with installed Noise ignores issuance cancellation without creating a tombstone
or retiring its tunnel. Closing that live session uses the authenticated peer disconnect;
delegation revocation remains a separate authorization operation.

### Path selection

The shared session retains authenticated direct and relay providers, and one side chooses
between them: the browser. Its heartbeat seals one probe on both providers at the same instant,
the daemon answers each on the carrier it arrived on, and only the datagram copy of a pong is a
sample. The samples cross the whole path, both relay legs and the edge included, and leave
with the browser's radio awake; the daemon's own downlink pings, which a sleeping cellular radio
answers seconds late, prove liveness and rank nothing. Display ACK round trips never feed the
choice.

Each provider's figure is its propagation floor: the lowest sample within `FLOOR_WINDOW_MS`
(20 s, five heartbeat rounds, `packages/merkur-client/src/session/path_selection.rs`), kept by
a windowed minimum filter. A wake-up, a queue or a busy worker only raises a sample, so the
floor ignores them; a route that really slowed rises once its old minimum leaves the window, and
a move to another network restarts every floor. The lower floor carries the session, an exact
tie goes to direct, a measured provider outranks an unmeasured one, and the relay, registered
first, leads until anything is measured. The displayed RTT is the smoothed raw sample.

The browser announces its choice and both floors to the daemon in a sealed CTRL record,
`MSG_TYPE_CARRIER_PRIMARY` (`merkur_wire::protocol::CarrierPrimary`), whenever either changes;
its counter restarts with each Noise session, and the daemon keeps the newest. Every daemon send
that names one carrier takes the announced one while it is live, else the other live carrier,
and the edge before the first announcement. Display placement ranks carriers by their exact
QUIC queues, windows, pacers and loss with the announced floor as their delay, so the two ends
never disagree about which path is faster. A carrier announced unmeasured beside a measured one
takes no display: the browser retired it or has not timed it, and the announcement rides the
primary's data lane, so it arrives even when the `webtransport_direct_lost` notice is held on a
signaling connection the browser's network move left behind. A send that fails on the selected carrier still falls
through to the other, and redundancy is only for explicitly redundant frames or a primary whose
sends are failing. Direct admission adds a
path to the existing authenticated session and preserves the display generation, row baselines,
and what the browser's rows taught both ends' MZ models. The daemon's direct-WebTransport certificate is
self-signed and short-lived; rotation swaps the TLS configuration on the live socket, and a
manifest carrying the new hash is the whole handoff.

### Browser delegation revocation

The browser's 30-day delegation, its access token, and its refresh family all name the same
`delegationId`. Access tokens last at most 15 minutes; refresh rotation cannot extend the
certificate's fixed expiry. A revocation from Settings or an explicit logout disables the target
refresh families at once and writes one durable outbox command per linked daemon. For each
`delegation_revoke`, the dataplane verifies the root-signed actor certificate and the
delegate-signed target statement, persists the tombstone, and evicts affected peers before the
command is acknowledged. An already active direct transport therefore ends only when the daemon
receives the statement, so revocation can be delayed while a daemon is offline.

## Browser Transport States

These states exist so the UI can tell the truth about the connection and so recovery acts on
evidence rather than on timers. The rule that shapes them: **only proof displaces a carrier.**

### Lifecycle

The shared Rust session owns authentication, recovery and the heartbeat ladder. The browser
adapter projects its status into the UI: connecting and authenticating show Connecting,
authenticated readiness shows Connected, recovery shows Reconnecting, and a paused relay
retains its explicit paused state. A terminal failure closes the worker owner. Session-ready
signaling alone never enables terminal controls: completed Noise authentication and the data
attachment's acknowledged pairing are required.

An established session can remain dormant while it has no working path. Dormancy has no browser
teardown deadline; only authenticated readiness or a terminal lifecycle event ends it.

### One recovery owner

`packages/merkur-client/src/session.rs` owns one attempt and one retry schedule from issuance
through hybrid authentication and established Noise. Queuing or writing `session_auth` is only
a milestone. Initial and resumed HTTP availability and carrier failures share the same
exponential retry history; authenticated readiness resets it. Invalid issuance responses,
binding or authentication failures, explicit authorization denial, and an unlinked daemon
terminate the owner. The terminal owner's `browserNodeId` stays
stable across all attempts. Attempt and carrier generations fence RPC results, callbacks,
watchdogs, and cancellation. A replacement owner waits for the old attempt's cleanup.

Connectivity hints during an attempt neither interrupt it nor queue a successor. During backoff,
a hint wakes the existing wait without resetting its exponent. On an established session it may
start one authenticated candidate while the incumbent continues serving. A page suspension of at
least `CARRIER_IDLE_DEATH_MS` is evidence for that race, not proof of native carrier death.
Suspension does not establish either remote peer's detach time, so elapsed page wall time never
forces fresh issuance or ends recovery. IPv4 and IPv6 browser-IP observations are kept separately;
a change within one family releases direct-candidate admission only.

A page coming back from the background (`visibilitychange` to visible, or Chromium's `resume`)
is `Session::resumed`: the same probe and candidate as a hint, plus one resume request
(`POST /api/sessions/resume`). The page cannot know how long it slept, so it asks whenever it
returns. The request carries both a fresh issuance's bootstrap and the renewal of the session it
last held, and the daemon decides between them: the server delivers the bootstrap as a
`session_start` naming that session (`resumesSessionId`, the session id from the server's own
record of the issuance), and the dataplane refuses it as `lineage_held` while it still holds that
browser's lineage of that session (`session::liveness::holds_lineage`). A refused start installs
nothing and the server answers with the renewal capability, signed without reaching the daemon
again; an accepted one is the answer, and the server then retires the old issuance. One successor
at a time is delivered for a lineage: a resume claims it before delivery and releases it once the
refused successor or the retired old issuance is settled. A second resume of the same lineage
meanwhile is a conflict, unless the claimant's issuance can no longer commit (cancelled, expired
or gone), so the daemon never keeps one successor while another stays committed.

A held answer is a renewal routed through the candidate. Signed while the candidate dials, it
leaves on the candidate's proof stream ahead of the rebind request, and the daemon, which admits a
renewal from the lineage's holder on a candidate, judges the rebind under the renewed epoch, so a
lapsed epoch costs no `lineage_expired` refusal round trip. A renewal not yet signed when the
candidate connects does not hold the rebind; the refusal remains the authoritative signal, and
the renewal then rides the same candidate. If the incumbent answers first, the candidate is
cancelled and the renewal continues on signaling. An issued answer is a lineage the daemon no
longer holds: the candidate ends and the session takes the issuance at once, where it would
otherwise have learned that from the edge's `counterpart_present: false` and only then asked. That
verdict arriving first waits for the answer; a held answer after it starts over with a fresh
issuance.

The main thread bridges credentials and HTTP, forwards DOM hints, projects status, and replaces a
failed worker once per explicit failure. It has no session retry ladder or reachability breaker.
The UI stays Reconnecting through transient failures and becomes Connected at authenticated
readiness. Explicit authorization rejection, an unlinked daemon, owner cancellation, and sign-out
end recovery; no retry count does. A worker failure ends that worker's owner and starts its replacement.

### Detecting a dead carrier

The heartbeat (`packages/merkur-client/src/liveness.rs`) measures acknowledged uplink
progress. Outbound traffic arms a one-RTO deadline; an unanswered probe starts a candidate
without retiring the incumbent. Connectivity and resume hints can start the same race immediately.
The candidate uses an isolated proof stream, so a completed edge dial alone cannot displace a
working session.

A browser that adopted a direct path on the daemon's own listener remembers that endpoint
(address and certificate pin; a router admission or a native pair is never remembered) until a
manifest names another certificate or a dial to it fails its handshake, so an endpoint
unreachable from the network the browser is on now is not dialled again. Every candidate also
dials it, beside the edge attachment, and the attempt's flights ride whichever handshake
completes first. On the direct connection they
are records on its control stream before any upgrade; the daemon answers there, and closes the
connection unless its first record proved the lineage. Those records are in the clear and hold no
Noise counter, so each waits for that connection's own writer, not the incumbent's: a sealed
control write that never completes on a dead incumbent holds back neither the flights nor the
reading of the daemon's answers (`Session::admits_control`). Behind its rebind answer the daemon
sends the upgrade challenge unprompted, bound to the successor generation; the client answers it
behind its final, under the successor's upgrade secret, so the daemon admits the connection as the
successor's direct path only once that successor committed. The edge candidate then joins the
committed generation with `session_rebind_join`, proven under the committed chaining secret over
the routing nonce the edge forwarded for it; the daemon's answer selects it as signaling, and the
data attachments follow only then. A direct connection that ends mid-attempt hands the flights to
the edge attachment: a final it carried is reconciled there first. When the edge attachment
carried the flights, a direct connection that completed its handshake runs the ordinary upgrade
once the commit is acknowledged; one still dialling closes.

The edge is not needed to rebind over the LAN. An edge attachment that fails or ends while the
direct connection carries the flights, or before any left, leaves the attempt to the direct
connection alone, and the attempt ends only with it. A session committed that way stands on its
direct path with no relay: a fresh edge candidate is dialled on the reconnect backoff (no event
says the edge is back) and joins as above once the edge answers, and one the edge refuses is
followed by another. Only when the direct path itself closes before an edge joined does the
session recover, with the trigger `direct-closed`.

A dead carrier need not report its death. A WebTransport that died while the page was suspended
can stay open in the browser with a datagram write that never settles. The browser host writes
datagrams on one lane per carrier (`apps/web/src/transport/carrier-datagram-lanes.ts`): a stalled
write holds only that carrier's later datagrams, and the candidate dial, account requests, and
every other carrier's traffic proceed.

An idle session exchanges one question and one answer every `HEARTBEAT_INTERVAL_MS` (4 s). The
browser's ping is a datagram and the daemon answers with one. The next ping on that path echoes the
clock of the answer and how long the browser held it, which completes the daemon's round trip too, so
the daemon pings only a path that completed none for `PATH_HEARTBEAT_INTERVAL_MS` (5 s), or at once
when a ping echoes nothing although an answer went out.

One lost datagram must not start a candidate. An answer that has not come when it was expected is
asked for again on the reliable stream, inside the same deadline, and the daemon answers a ping from
the stream there as well as by datagram. Where a second answer would come only past the deadline
(`Heartbeat::second_answer_late`: nothing measured yet, or an answer expected later than half the
RTO) the first ping goes on the stream, as every relay ping does once the session has lost something
(`has_lost`) or a deadline has lapsed. An adopted direct path's ping always does, because an answer
missing there retires the path. Both ends of a relay connection send a QUIC keep-alive only
after 12 s without other traffic, inside the 30 s idle timeout.

The steady tick and the probe ladder send CTRL pings. An input emit arms the deadline and sends no
ping: the display frame that states the input, or its input ACK, is the proof. That frame is
one datagram, so when no answer is heard the input's resend asks every carrier with a ping, once
for a deadline (`Heartbeat::answer_overdue`), and the second answer retracts the deadline before it
lapses. The resend's datagram also goes out on the other carrier when two are live, as the same
sealed record, so a keystroke does not wait for its carrier to be found dead; the replay window
drops the second copy. On a long round trip the second answer would come too late: where the resend's delay plus one more answer reaches
past the RTO, or before anything has been measured, the run that arms the deadline sets the
`input_run` flag for a reliable answer (`Heartbeat::one_answer_only`). The daemon then sends the
input ACK on the reliable lane although a display frame states the input, or, when no ACK will
follow promptly because the PTY writer was busy or the run waited on a gap, a refusal or retained
input, an empty pong at once on both lanes. It gives that answer once for an input sequence, and again
only to a run marked as a retransmission.

The frame that first states an input also states how long the daemon held it, in whole
milliseconds up to 14. The send time of the run, less that, is a round trip sample for the RTO and
the displayed latency, voided by Karn's rule once the input is sent again. A longer or unknown hold,
and input that first arrived on a stream, are no sample. The sample never enters a propagation floor:
path selection compares pings sent on both carriers at one instant.

| Event | Effect |
| --- | --- |
| Pong, input ACK or display frame covering the armed emit, with live incumbent signaling and before the candidate final | Cancel the candidate and keep the incumbent |
| First unanswered probe or connectivity hint | Dial and authenticate one candidate concurrently with incumbent probes |
| Candidate final sent | Retain both possible secrets; later incumbent traffic cannot roll back a possible commit |
| Authenticated successor commit acknowledgement | Publish the candidate and retire the incumbent |
| Candidate closes before its final | Dispose only candidate state |
| Candidate dial the edge does not take | Also renew, so the next candidate pins the hashes the edge serves now |
| Candidate closes after its final | Reconcile the exact pending attempt on the next candidate |
| No daemon attachment at the edge | Request a new issuance to restore the daemon leg |

Once the incumbent signaling carrier closes, its confirmed data attachments may continue
serving until they close or the successor commits. Recovery does not redial or claim data
attachments for that dead signaling owner: the authenticated successor opens its own pair.
Unconfirmed attachments retire immediately, including repairs whose dial is still queued.
Traffic from a surviving data attachment cannot cancel the replacement of closed signaling.

A rebind commits over signaling alone, so the browser can be back before the daemon's interactive
lane is. While the peer stays authenticated the daemon keeps dialing a failed signaling or
interactive lane with backoff; while a carrier gap is armed, the gap's deadline ends the
interactive one. The relay can still hold the daemon's dead attachment and pair the browser with
it, and a HELLO written there is lost. When the relay reports a new daemon attachment on a data
lane whose HELLO is unacknowledged, the client sends the claim and the HELLO again.

Inbound display alone proves only the downlink. A pong, an input ACK, or a display frame that states
emitted input proves the round trip. Attempt timers bound retained work; they cannot prove remote death.
Dormancy remains separate from candidate selection and is not armed while a direct path carries
the terminal. Input retains its existing wire sequence namespace across a rebind: the incumbent
can advance after the daemon captures the answer's input watermark, so that snapshot must not
renumber later input. Once a candidate final has been sent, incumbent progress and a late
incumbent data acknowledgement cannot report Ready: the final may already have committed at
the daemon. An unresolved final retains its reconciliation retry even if predecessor progress
settles liveness or a subsequent dial fails. Once publication selects a successor, its
interactive data acknowledgement restores readiness.

### Recovery budget

| Phase | Wait | Bound |
| --- | --- | --- |
| Detect | First unanswered RTO, or an immediate connectivity hint | RTO is `RTO_INITIAL_MS` (1000 ms) before a sample, then SRTT + 4·RTTVAR clamped to `RTO_FLOOR_MS` (250 ms) .. `RTO_CEIL_MS` (3000 ms) |
| Dial candidate | Concurrent with incumbent probes | Rust `Session` arms `AUTH_PHASE_WATCHDOG_MS` (10 s) when it creates the candidate; native carrier handshake and routing-preface completion must arrive within it |
| Authenticate candidate | Request/answer, then final/commit acknowledgement | Rust `Session`'s `AUTH_PHASE_WATCHDOG_MS` (10 s) |
| Publish | Verified successor acknowledgement | Data attachments activate after publication |

The client RTO constants live in `packages/merkur-client/src/liveness.rs`; authentication and
recovery attempt bounds live in `packages/merkur-client/src/session.rs`. Signaling has independent transport ownership and
congestion state from display at every hop. Candidate proof records use their own bounded stream
and queues. A dial that cannot reach the edge retries; an absent daemon attachment causes full
issuance. Every edge handshake of the page passes one admission queue in front of Chromium's
per-page WebTransport throttle, which delays each handshake exponentially in the number still
pending and keeps a repeated failure to the same address pending for five minutes. A request
cancelled in that queue never reaches Chromium. A started handshake is never cancelled, because
cancelling it counts as a failure; an abandoned one is closed after Chromium decides it. After a
failed handshake only one runs at a time until one succeeds, and none starts while the browser
reports no network. An authenticated `session_rebind_refused` answers policy rejection immediately. Expiry
or generation exhaustion obtains a fresh authorization epoch and retries with a fresh KEM key
while retaining the candidate's routing nonce. Other verified refusals lead to full issuance.
Lost commit evidence is reconciled under the two possible chaining secrets before another rebind;
transport presence cannot authenticate a refusal or a successful answer.

### Daemon peer lifecycle

One owner loop owns all peer state. A counterpart detach is classified once
(`classify_counterpart_detach`) into one of four outcomes:

| Outcome | Condition | Effect |
| --- | --- | --- |
| `Ignore` | A direct path is still available | Nothing changes |
| `Retire` | Unauthenticated, or no display cache | Peer dropped |
| `Park` | No rebind lineage | Tunnel closed, lineage and Noise cleared, display cache kept for `PARKED_PEER_TTL_MS` (30 min) |
| `Rebind` | Otherwise | Tunnel held; a carrier-gap window is armed for `REBIND_WINDOW_MS` (60 s) minus one heartbeat tick |

A peer that loses its last path is held or parked by one decision
(`session::liveness::hold_for_rebind`), whichever path went last: the liveness sweep finding
every path quiet and a closing direct carrier with no live edge path both ask it. An armed
window keeps the peer, a `Rebind` classification arms one, and anything else parks. A session
the browser held on its direct path therefore survives a gap exactly as a relayed one does.

A silence need not mean the browser left: its process may only have stopped sending. The hold
therefore closes the edge tunnel only when the edge itself has stopped acknowledging it
(`EdgeTunnel::edge_answers`, QUIC's probe timeout count since the last acknowledgement), asked when
the window is armed and on every heartbeat tick until it ends. On a tunnel it kept, the next frame
that opens under the session's keys ends the gap (`end_silence`): the edge path is available again, a
probe leaves at once, and the session goes on without a dial or fresh keys. A counterpart attaching
at the edge, or a frame that does not open, ends nothing.

Within the window a `session_rebind` is admitted only on an exact generation match and a valid
chaining-secret proof (`apps/daemon/dataplane/src/session/rebind_flow.rs`). Invalid proofs leave
the lineage unchanged; identical retransmissions reuse the held answer. Each signed authorization
epoch permits `MAX_REBIND_GENERATIONS` (8) commits before renewal. The daemon enforces the actual
capability and delegation deadlines. An expired epoch stays retained within the carrier-gap window
so the browser can renew it over the isolated signaling lane. Renewal creates no issuance, resets
no terminal/input/display state, and does not change the cryptographic generation.
The one commit point is the authenticated successor Noise final message; a valid request alone
never spends the chaining secret. A failed or expired attempt leaves the incumbent keys intact.
A committed final retires the predecessor data attachments and waits for the successor's
interactive data rendezvous. This pending attachment is not an all-paths-down event and does
not arm a carrier-gap window. A matching interactive HELLO completes it; retirement of the
owning signaling lane ends the wait and restores normal loss classification. A replacement
interactive attachment announced over authenticated signaling follows the same rule.
The 60 s window matches the edge's unpaired-slot lifetime. Those windows begin on each
remote peer's own detach event; the browser uses the counterpart's protocol outcome rather
than inferring their expiry from its page-suspension duration.

## Edge Relay

The edge exists so a daemon behind NAT can be reached without the server touching terminal
bytes. It terminates WebTransport and forwards application frames blindly. It holds no account
material, no session-token signing key, no Noise PSK, and no terminal decryption path. It runs as
a transient systemd user with no capabilities and `NoNewPrivileges`; only its state directory,
`/var/lib/merkur-edge`, is writable, for its certificate and egress ledger (see
[the app host](releases.md#the-app-host)).

### Three connections and the routing preface

Browser and daemon each open three independent QUIC connections: signaling
(`<session>#signaling`), interactive data (`<session>`), and receive-oriented bulk data
(`<session>#bulk`). Signaling never shares a congestion window, pacer, reliable queue, or PTO
backoff with display. Each connection starts with a length-delimited routing preface:

```json
{
  "session_id": "opaque-rendezvous-id",
  "role": "browser",
  "version": 8,
  "attachment": { "kind": "primary" },
  "daemon_id": "daemon-id",
  "ticket": "server-signed-attach-ticket"
}
```

The daemon sends the same shape with `"role": "daemon"` and
`"attachment": { "kind": "tunnel", "incarnation": "<base64url-16-bytes>" }`, naming the dataplane
process that dials (see [daemon incarnations](#daemon-incarnations)). The ticket is the edge's admission
check, verified before the peer reaches the splice registry: the browser's comes with its
session issuance and binds that session and daemon for the session's whole life, rebinds
included; the daemon's rides every control lease, binds only its daemon id, and expires after
90 s, so an unlinked or disconnected daemon stops being admitted. A slot pairs only
attachments naming one daemon. The format and its bounds are in
[`apps/edge/README.md`](../apps/edge/README.md#routing-preface). The preface stream stays open, and its
reverse direction carries `SpliceControlEvent`s in the same `[u32 BE len][JSON]` envelope:
`counterpart_present`, `counterpart_attached`, `counterpart_detached`, `counterpart_responsive`,
and `counterpart_probing`, each naming the concrete counterpart attachment id so a delayed event
from a replaced carrier cannot revive stale evidence. The signaling-only
`relay_data_paused` event instead carries one boolean `paused`, describing the edge budget.
The relay admits a ticket, not a
session: it never authenticates either end, so a verdict may only make a peer wait longer or
stop waiting sooner; it can never make a peer accept, admit,
spend, or discard anything. The daemon also opens one stream prefixed `merkur-edge-quote-v1`, on
which the edge writes QUIC delivery quotes for the browser-facing leg
([observability](observability.md)).

### Candidate handover

A browser signaling preface may instead carry
`"attachment": { "kind": "candidate", "nonce": "<base64url-32-bytes>" }`.
The edge does not insert that candidate into the splice registry. It opens a proof stream to the
exact existing daemon signaling attachment and forwards the routing nonce as bounded metadata.
The request MAC covers the same nonce. A candidate cannot send terminal data or replace the
incumbent through this path.

The second browser bidirectional stream carries `[u32 BE length][opaque proof]` records. The
daemon's responses add one edge-facing selection byte before that envelope. Only the serialized
daemon owner can mark its committed candidate for selection. The edge compares the retained daemon
attachment id under the registry lock before replacing the browser; a changed or expired daemon
attachment invalidates promotion. The edge strips the selection byte and relays the authenticated
acknowledgement. Admission owns cancellation cleanup for the promoted browser until the response
and proof ingress shutdown finish; a control-stream failure detaches that exact attachment.
The browser verifies the acknowledgement before publishing successor Noise and writing the
interactive and bulk prefaces on the data connections it held open beside the candidate.

Proof records are limited to 64 KiB. The edge admits at most 64 concurrent proof tasks and two per
daemon signaling attachment; the daemon admits two proof streams per signaling connection. Each
attempt has a 10 s retention bound and bounded request/response queues. Closing a candidate
revokes its exact reply owner. Neither capacity refusal nor candidate failure retires the incumbent.

### Stream framing

After the prefaces the edge forwards opaque datagrams and three kinds of reliable stream. A
**durable** stream carries a one-byte prefix with both flags below clear and a six-bit channel
id, then repeated length-delimited bodies. On egress the edge prepends the source attachment id once
per stream:

```text
endpoint → edge: [channel: u8][body_len: u32 big-endian][opaque body]...
edge → endpoint: [source_attachment: u64 big-endian][channel: u8][body_len][opaque body]...
```

A **finite** stream sets the prefix's high bit and carries exactly one transfer:
`[prefix:u8][total_bytes:u32 big-endian][sealed bytes][FIN]`. It pins its destination attachment
and never rotates onto a successor. Finite transfers carry graphics content
([graphics contract](graphics.md)).

A **flow** stream clears the high bit and sets bit 6, `[0x40 | channel][opaque bytes…][FIN]`, and
carries one direction of a tunnel flow for as long as one carrier does: a segment
([wire spec](session-wire-spec.md) §13). It has no length the edge could check, so it ends on its
FIN, a reset, the destination's STOP_SENDING, or a change of either attachment; it pins its
destination like a finite transfer and never rotates. A segment waits for destination stream
credit with no clock and fails alone, and one past the per-attachment bound is refused alone.
A flow segment's stream window is what its destination drains in one round trip of its source,
64 KiB to quinn's 1.25 MB, which every stream is granted before its class is known, so an
attachment's 51 segments hold at most 64 MiB unread at the edge.

| Limit | Value |
| --- | --- |
| Bidirectional streams per connection | 3: the WebTransport request, the routing preface, and a daemon's delivery quote or a browser candidate's proof |
| Durable slots per attachment | 5 |
| Finite slots per attachment | 32 |
| Finite transfer size | 16 MiB |
| Finite budget per destination direction | 64 MiB |
| Finite budget registry-wide | 256 MiB |
| Flow slots per attachment | 51 |
| Flow segment stream window | 64 KiB to 1.25 MB |
| Read batch | 16 chunks or 16 KiB |
| Datagram mailbox per session | 256 batches of up to 8 datagrams |

The datagrams one QUIC packet carried are read as one batch and, when there are several,
admitted to the destination under one egress hold, so they leave the edge in one packet too.

A QUIC acknowledgement rides in the next packet the other way, and waits for one: up to 100 ms
toward a browser, from the edge and from the daemon's direct listener (`BROWSER_ACK_DELAY`), and
5 ms or one packet between the daemon and the edge, which ask it of each other by ACK_FREQUENCY.
Toward a browser it leaves at once for a gap, or for two full packets' worth of bytes
(`ACK_AT_ONCE_BYTES`); counting packets instead would answer every pair of keystrokes with a
packet of its own. The browser adds the delay
to its probe timeout, so the loss of a stream packet nothing follows costs it 75 ms more than at
QUIC's default of 25 ms. Input and display ACKs have their own resends.

Credit is hop by hop: the relay reads a source batch only once its destination write returns, so
a daemon cannot put a whole image transfer ahead of every session's input and echoes. Finite
streams have lower priority than durable lanes, and interactive packets never wait on the image
pacer.

### Lanes and counterpart replacement

Signaling carries only channel `0x00`. Interactive carries datagrams, input, control, and
reliable display until bulk is proven. Bulk isolates large reliable display commits from input.
All three browser dials start in the same turn, signaling first; authentication never waits for
data dials.

A connection can be opened before its preface is known and **held**: the client completes its
QUIC and WebTransport handshake and writes nothing until the core names the preface
(`Action::Dial` without a preface, then `Action::Preface`). The edge gives such a connection only a
pending-pool place ([`apps/edge/README.md`](../apps/edge/README.md#before-the-ticket)). An issuance
holds its three lanes to the edge the last issuance named (`EdgeHint`: in memory across recoveries,
kept by the browser's main thread as `merkur:last-edge` for a cold start) while the server answers;
a rebind candidate holds its successor's interactive and bulk lanes beside it. Only the attachment
they were opened for takes them: the issuance's three lanes when the answer names that same edge
and certificate hashes, the published successor's data lanes after its commit is verified. Writing
a routing preface changes the edge's state, so no held connection writes one earlier; every other
held connection closes.

The direct endpoint the browser last adopted on the daemon's own listener (`DirectHint`) is kept
the same way: in memory across recoveries, and by the main thread as `merkur:last-direct`, with
the daemon it belongs to, for a cold start (`Action::RememberDirect` writes and clears it). An
issuance dials it beside its three lanes. The dial carries nothing until the session is
authenticated; then it runs the ordinary upgrade, so the session reaches its direct path without
waiting for a manifest and its race. A race that adopted a path first closes it. When the dial
completes its handshake before signaling, genesis flight 1 rides it instead: the daemon finds the
browser by the server's pending offer of that exact session, nonce and key, answers flight 2 on
the dial, and flight 3 and the upgrade follow there. Signaling attaches as usual and carries the
data claims once up. A refusal on the dial is silence and closes it; the client then sends flight 1
on signaling.

After Noise, the browser sends each data connection's `data_attach` nonce claim on
signaling and its HELLO on the data connection in the same flight. The nonce ACK establishes
interactive readiness directly; only bulk reports downstream delivery with `data_received` on
signaling, so the daemon can admit reliable display to that lane.

A persistent reliable lane is **source-owned**, not pair-owned: its actor keeps the source stream
while a destination watch rotates across counterpart attachments, so one browser `CONNECTION_CLOSE`
cannot kill the daemon's long-lived lane and no partial record crosses an attachment boundary. When
the source connection ends, the edge resets its destination streams with WebTransport application
code `1` (HTTP/3 code `0x52e4a40fa8dc`). A source stream reset with `WT_SESSION_GONE` counts as that end:
a closing browser sends it before its connection's close arrives. Browser, native client, and daemon relay readers release
those streams and retain the carrier, even if a successor prefix has already arrived or the retired
prefix or record is incomplete. Retirement grants no authentication or key-cut authority. An
unexpected durable FIN, malformed record or other stream reset remains a carrier fault; direct
carriers do not accept the relay's retirement code. The daemon's three connections are durable; an
ordinary browser rebind attaches fresh browser connections and pays no daemon dial. Each fresh
browser connection resumes the capacity its predecessor on the same lane demonstrated (RFC 9959
Careful Resume, see [performance](performance.md)) when the browser and edge addresses match, so the
first full-screen update after a same-network rebind does not slow-start from the initial window.

A daemon-side network path change
migrates the QUIC connection (connection id, not 4-tuple), costing one path-validation round trip
rather than a redial; Chromium performs no WebTransport migration, so a browser-side change runs
the full carrier rebind.

Browser reliable readers accumulate the four-byte big-endian record length directly from native
chunks, including split headers. The bound is the sealed-record bound both ends admit
(`MAX_TRANSPORT_FRAME_BYTES`, 8 MiB). Each bounded body owns its buffer, allocated once its last
byte has arrived, so a header claiming a length reserves nothing on its own. An end before any
header byte is clean completion; an end within a header or body is a truncated record.

### Edge egress admission

Each edge replica meters its configured NIC once per second and keeps crash-conservative
monthly GiB reservations on its identity volume. Reaching the data budget retires interactive
and bulk splices and refuses their primary prefaces with application close code `0x4d03`
and reason exactly `egress-budget`; signaling labels
and candidate attachments remain available until the additional signaling reserve is spent.
At the combined threshold every attachment closes and incoming QUIC Initials are silently
ignored until the next UTC month. Every budget close uses that same code and reason;
peers require both, separately from `0x4d01` / `counterpart-detached`.

Primary and candidate signaling attachments receive `{"type":"relay_data_paused","paused":true}`
after their initial presence event only when already paused. `Open` adds zero attachment
bytes. The registry publishes the newest budget state before retiring data lanes; signaling
control writers send `true` on `Open -> SignalingOnly` and `false` on reopening at the first
new-month sample. Candidate promotion carries the same budget watcher into the session loop;
selected control records finish before promotion completes, and an unsent reopening remains
pending across the handoff. `Stopped` sends no event. A pause event or a typed data-lane budget close
pauses both data lanes. Neither peer redials, counts attempts, parks, or rebinds for that
pause. A `false` event immediately dials exactly the paused lanes with fresh generations and
attempt budgets; no peer resume timer is involved. The daemon retains its peer while its
paired signaling attachment remains live. Direct negotiation and direct data remain usable.
The browser's existing link status shows a monthly relay pause when no direct carrier is
available, through the existing worker metrics message. A typed signaling-lane budget close
uses ordinary signaling recovery with the `edge-egress-budget` trigger and a budget status.
The relay remains blind to payloads. NIC samples include
retransmissions, handshakes, registration, and telemetry; sampled enforcement can overshoot
between observations and is not a strict wire-byte quota. The container's HTB cap separately
bounds the sending rate. See [the edge budget](../apps/edge/README.md#monthly-egress-budget)
for durability, counter-reset semantics, configuration, and operational limits.

### Registration and certificate rotation

Each edge registers its replica id, region label, replica-specific URL and two certificate
hashes, the one it serves and then the one it will serve next, at `POST /api/edge/register`
(`apps/edge/src/register.rs`), signed with a distinct 64-byte key per edge over method, path,
timestamp, nonce, and body digest using HMAC-SHA-512. It publishes again every 30 s heartbeat.
Initial publication must succeed before relay admission begins. Network failures and HTTP
404, 429 and 5xx responses retry on the startup backoff; during maintenance they leave the
endpoint and live splices intact and publication retries at the next heartbeat. HTTP 401/403,
other rejected statuses and local configuration errors remain terminal.
Redis rejects two live replica ids claiming one URL. Because the splice registry is per process
and in memory, each replica must own its address: scale by adding replicas with distinct
addresses, never by putting two behind one.

A hash-pinned certificate may be valid for at most 14 days, so the edge rotates
(`apps/edge/src/cert.rs`). It keeps both certificates in its identity volume, each valid
13 days. A rotation is due once the next certificate has been published for
`ROTATION_PERIOD` (6 days) or the served one is two periods old. It generates and persists a
new next certificate, hot-reloads the endpoint onto the one already published as next, without
interrupting established connections, and publishes the new pair at once. A peer pins both
hashes it was handed, so any pair it learned since the last rotation still dials after the
next one. The server hands the pair out with every issuance, every renewal answer
(`edgeCertHashes`, for the edge the renewal names) and every daemon `registered` and `lease`
message. A browser candidate dial that the edge does not take starts a renewal: the browser
cannot tell a certificate it no longer pins from an unreachable edge, so it asks the server,
which holds the registration, and the next candidate pins its answer. An answer that changes the
pins ends the retry's backoff, which spaces repeats of one dial. A daemon receives the newest pair
within one 20 s lease.

### Daemon incarnations

Every dataplane process draws a random 16-byte incarnation at start and names it in each
daemon preface. The edge remembers the newest incarnation per daemon id while that daemon has
registry slots, including browser-only half-pairs, and removes the record with its final slot.
An announcement without slots retains no record. A verified tunnel preface names its incarnation
before quote setup begins and retires every slot the earlier incarnation held. Each browser
counterpart closes at once. Delayed quote setup completes only its admitted attachment; it
cannot supersede a later incarnation. A clean shutdown closes its connections, but a crashed
dataplane cannot, and without this the edge would hold its slots until the dead connections'
30 s idle timeout before any browser re-issued. The dataplane does not wait for a session to
announce itself: whenever the daemon hands it an edge admission (the attach ticket and the
registered edges, on `registered`, every `lease` and every dataplane restart), it opens one
connection with an `announce` preface (`"attachment": { "kind": "announce", "incarnation": … }`
and an empty `session_id`) to each edge it has not yet announced itself to. The edge retires the
earlier incarnation's slots and closes that connection with application close code `0x4d04`
and reason `incarnation-announced`. A failed announcement is retried with the next
admission. An account that may not use the service (`docs/security.md`, Billing, Access) is sent
`relay: null` instead of the tickets and edges, and the daemon hands the dataplane an empty
admission, which withdraws the attach ticket and every edge, so the dataplane opens no edge
connection until a later `lease` brings a relay back. A tunnel already spliced is restated under
each lease's ticket (`edge_tunnel::spawn_ticket_restater`), and the edge closes one whose newest
ticket expired with `0x4d06` (`ticket-expired`), so it ends within one ticket lifetime of the
last lease that carried a relay.

## Direct-Path Candidates

A direct path removes the relay hop when the browser can reach the daemon. The daemon publishes
its candidates; the browser orders and dials them. Seven candidate kinds exist:

| Kind | What it is |
| --- | --- |
| `host4` | A routable IPv4 host address: RFC 1918 LAN, RFC 6598 CGNAT, or global |
| `host6` | A routable IPv6 host address: global, or RFC 4193 unique-local on an overlay |
| `srflx` | The public endpoint observed from the live WebTransport socket by an authenticated STUN probe, including the translated port |
| `nat_map` | An explicit port-mapping lease; the one kind that does not depend on NAT filter state |
| `loopback` | `127.0.0.1` or `::1`, offered only to a browser the edge observed on loopback |
| `tftp` | An endpoint on its own interface-bound QUIC socket, STUN-observed for IPv4 or the owned IPv6 address, prepared by a TFTP read request from that exact socket |
| `sip` | An SDP media endpoint on a separate interface-bound QUIC socket; a correlated allocation observation replaces the requested tuple when a helper rewrites it |

Every browser gets the daemon's whole candidate set, its **manifest**. Whether a LAN, overlay or
reflexive candidate answers is something only a dial establishes, so no address heuristic
narrows it. The one exception is a fact: a browser the edge observed on loopback runs on this
host (the dev and e2e topology) and gets this host's loopback addresses alone. The collector
ranks each family best first, and a global IPv6 address the gateway holds a pinhole for ranks
first in its family. Each candidate carries a `scope`: `public`, or `local` for private, CGNAT,
unique-local, link-local and loopback addresses, exactly the targets a browser's local network
access permission gates. `MAX_WEBTRANSPORT_OFFER_CANDIDATES` (10) bounds what the parsers accept.

### The browser's address

The daemon learns where the browser is from the edge, never from the browser or the server. The
edge reports the address quinn *validated* on the browser's committed signaling connection, not
a source address seen once, as `observed_path` to the browser and `counterpart_path` to the
daemon, and again on every change of IP; a port-only NAT rebinding reports nothing. A rebind
candidate's connection carries its own validated address in its candidate metadata, and that
becomes the browser's address when the candidate commits.

The daemon sends `webtransport_manifest` `{generation, certHash, candidates, nat,
browserAddress, punch, admissionPending, mac}` once authentication completes and the address is known, in either
order; again when the first Noise handshake completes, because router preparation binds only an
E2E-ready session and the first manifest left before it could be queued; when a rebind commits;
when the committed carrier's address changes, which is how a
connection that migrates (Safari's) moves networks; and when its candidates or certificate
change. `generation` orders one peer's manifests. `admission_pending` means router
preparation or allocation observation is still running. Successful preparations progressively
extend the same generation; an observed allocation replaces its requested endpoint in that
generation. The last result carries the complete candidate set and `admission_pending: false`.
Older generations and duplicate final results do not start another constructor. Every manifest
and punch outcome carries `mac`, the daemon's HMAC-SHA-512 under the traversal key derived from
the current direct-upgrade secret and session id, over a canonical transcript of every field the
browser acts on. The edge carries both, so the browser reads neither until the MAC verifies: a
relay cannot substitute the certificate pin, a candidate, the address or a punch verdict. One
offered on a rebind candidate is read under the successor's secret once it commits.
LAN, host, explicit mapping and IPv6 candidates need not wait;
reflexive IPv4 candidates wait until a helper endpoint is offered before spending a handshake.
They do not wait for that endpoint's allocation observation or intermediate mapping acquisition.

### Keeping a reflexive candidate dialable

`srflx` names a NAT mapping the daemon did not ask for. Two mechanisms keep it usable, both on a
**send-only** clone of quinn's own UDP socket, so the same 4-tuple and mapping are used and
quinn keeps the only receive queue. The payload is one zero byte, which is not valid QUIC, STUN,
DTLS, or RTP and solicits no reply.

- **Keepalive.** One inert datagram goes to a STUN observer every seventh 2 s heartbeat tick
  (14 s), a two-fold margin under the 30 s idle timers real NATs commonly use.
- **Punch.** As it emits a manifest, the daemon queues a punch toward the manifest's
  `browserAddress`, which opens address-restricted filter state before the browser dials. A
  punch toward a private, CGNAT, unique-local, loopback, or link-local address is refused
  outright, since same-NAT is where a LAN candidate already wins and punching there would be an
  internal scan primitive. The punch runs off the owner loop, and every one queued ends in
  exactly one `webtransport_punch` `{generation, outcome, mac}`: `dispatched`, `refused`,
  `superseded`, or `expired`. The manifest says `punch: pending` when it queued one.

The browser dials a punched candidate, `srflx` toward an IPv4 browser or a global `host6` toward
an IPv6 one, only under a manifest built for its carrier's current address, and only once that
manifest's punch outcome arrived. Prepared helper candidates also require the manifest's
browser address to match the current carrier, and the candidate to have that same address
family. LAN, host and explicit lease candidates are dialable as soon as the manifest lands.

### Router admission

The Rust admission coordinator prepares independent accepting sockets for TFTP and SIP. It
keys work to the authenticated peer, session, rebind counter, manifest generation, validated
browser IP and daemon network epoch. Preparation uses only the validated carrier's address
family: an IPv4 observation cannot authorize an IPv6 helper destination. An interface/address
is selected explicitly for every socket; the default OS route is never used as a substitute.
macOS uses `IP_BOUND_IF` or `IPV6_BOUND_IF`; Linux uses the unprivileged `IP_UNICAST_IF` or
`IPV6_UNICAST_IF` option and a concrete local bind. IPv6 sockets accept IPv6 only.
Preparation and retirement run outside the terminal owner. All direct logical channels share
one QUIC connection and use the existing channel senders after authentication.

A TFTP request is a read request for a random nonexistent name in octet mode, sent to the
validated browser IP on UDP69 from the exact accepting socket. For IPv4, two distinct
authenticated STUN observer IPs must agree on that socket's external endpoint before it is offered. IPv6
uses an owned global interface address and the listener's port, without STUN credentials or
an IPv4 observation. This mechanism can admit a browser whose ephemeral source port is unknown
through a helper-enabled port-dependent filter. It does not discover a destination-dependent external mapping.

SIP uses a separate signaling socket directed to that browser's IP on UDP5060, with an SDP
media offer naming an exclusively owned even UDP listener port. IPv6 SDP uses `IN IP6` and
SIP hosts use bracketed IPv6 literals. Both media and adjacent silent RTCP ports remain
reserved for the coordinator's lifetime, including after a candidate retires: router-side
expiry is unobservable, so releasing either could expose a subsequently bound local service.
Reservations belong to the exact address, family and interface. At most 160 pairs (320 sockets)
are retained across both families. Allocation first reuses an owned pair only after every
listener, observer and gateway cleanup has released it, while preserving socket-lifetime
discovery history. The OS allocates an ephemeral media socket for a new pair; odd ports
and occupied companion ports are discarded before any SIP request leaves. Allocation never
searches neighboring WAN ports or restarts from a fixed local port after a daemon restart. The requested media port at the same
interface's observed public IPv4 or owned global IPv6 is a `sip` candidate, never a verified
`nat_map` lease. A helper can rewrite that address or port on collision or across NAT layers;
such a candidate can fail. Neither a send completion nor a STUN observation proves router acceptance.

IPv4 SIP offers retain full header names and shorten their metadata so complete media fields
can fit in an ordinary returning ICMP quote. Linux reads the signaling socket's unprivileged UDP error queue;
macOS uses an unprivileged ICMP datagram socket and matches the quoted signaling tuple.
Observation is installed before sending and runs independently of the initial candidate.
Only complete media fields under the exact offer ID, on the separately STUN-observed public
address, can replace that candidate. A quote is an untrusted hint; the certificate pin and
session-key proof establish the connection. Missing, shortened or unrelated quotes supply no
allocation. Observation ends after the admission network-exchange budget and cannot infer a
port from a checksum or a timeout.

When the first offer supplies no usable allocation, the same binding can acquire a mapping
from its first-hop gateway using PCP, NAT-PMP or UPnP. Presence discovery runs concurrently;
mapping requests run one at a time. A definitive refusal leaves the other proven protocols
eligible, while an unanswered mapping ends acquisition because it may have created state.
Each grant retains its actual external address and port, even when the address belongs to
an inner NAT. A live grant on the independently observed public address supplies a `nat_map`
candidate without requiring port parity or a second mapping. For an intermediate grant,
the first request suggests an even external port and the companion requests the next port.
Only live grants for an actual even adjacent pair in one address realm may be composed.
An intermediate pair is advertised in one further short SIP offer to
the same browser IP; only an observed outer allocation supplies a public `sip` candidate.
The intermediate address is never published as a public endpoint.

Acquisition finishes under socket custody even if preparation is cancelled, so a late MAP
response still produces owned cleanup. Grants renew from their granted lifetimes and remain
held through listener retirement and acknowledged deletion. An authenticated winner keeps
its grants until its own binding retires. A failed renewal retains the binding's grants until
retirement; one failed mapping cannot revoke admission through another prepared path. Allocation observation and grant maintenance add
no work to terminal frames or ACKs.

Each new admission attempt owns its own mechanism bindings. Consequently two browsers behind
one public IP do not consume the same one-shot TFTP expectation, and SIP cannot alter the
TFTP listener's router state. A replacement connection prepares fresh state from its actual
lifecycle event, rather than relying on a startup punch or periodic helper requests. The
coordinator admits at most 32 preparing/live peer cohorts and uses only the remaining slots
in the ten-candidate manifest bound. All listeners share the daemon's 64-session admission
semaphore. Candidates are published only after their helper sends complete; the ordinary
session-key upgrade proof still decides which connection may carry terminal frames.

A completed QUIC handshake on a live, unauthenticated SIP binding reoffers its current media
allocation from the same owned signaling socket. This replenishes one-shot helper admission
when a browser opens more than one QUIC flow for a constructor. The event precedes HTTP/3
CONNECT; no timer, guessed source port or additional round trip gates the established flow.
An intermediate mapping's send atomically replaces the retained offer. Sends serialize with
session authentication, binding retirement and network invalidation, so revoked preparation
cannot reoffer. Authentication releases the retained packet and signaling-socket clone.
Renewal cannot repair a second flow already cached as an untranslated connection by a router;
a helper send remains a candidate hint, and only the ordinary session proof establishes direct access.

A client reports completion of the exact manifest after its race and upgrade settle. The
peer retains that completion even when the coordinator wake queue is full.
Cancellation, a newer session/manifest or a network epoch change discards stale preparations
and losing bindings. Retirement drains only that listener's connection IDs. The exact
already-authenticated winner survives admission cleanup and later manifest changes until its
connection is retired by the session lifecycle. Losing-candidate cancellation cannot close
another terminal's direct carrier. On direct disconnection the surviving signaling carrier
receives a fresh manifest and preparation; a rebind uses the successor's session keys.

The ordinary adjacent-port punch still skips destination-dependent mappings and
port-dependent filters, because it lacks the browser's exact source port. The helper routes
supply additional admission without exposing that port to JavaScript. Networks without a
usable helper endpoint, LAN/public path, explicit mapping lease or IPv6 pinhole retain the
edge carrier. No port sweep, ICMP mapping search or candidate forwarding service runs in this
policy. A forwarded packet path is never classified as authenticated direct connectivity.

The WebTransport API can dial URLs but exposes no UDP bind, STUN, source-port choice, migration,
or multipath. Chrome and Firefox never migrate a WebTransport connection: their network change
is a new connection, which reaches the session by rebind. Safari's connections migrate. No
browser exposes a handover event: `online` and `offline` do not fire on a make-before-break
handover, and Chrome's workers never receive them. Chromium on Android fires `typechange` on
`navigator.connection`, the one hint there is; it only warms a standby carrier. The browser
dials candidates staggered. A race with no ready candidate waits for native handshake outcomes;
elapsed time includes browser scheduling and cannot establish path failure. Selection uses an
adaptive `GRACE_FLOOR_MS` .. `GRACE_CEILING_MS` (80 ms to 400 ms) grace after the first success. The edge relay carries the session throughout, and an unsuccessful race never
delays typing.

Each endpoint (`addr:port` under one certificate hash) gets one handshake per preparation and
network visit, page-wide (`apps/web/src/session/direct-dial-admission.ts`), because Chromium's throttle charges
every failed handshake against later dials, relay dials included. A visit is one stay on one
address, the one the edge validated on the active session's committed carrier: moving to another
address starts a new visit, and so does returning to an earlier one. Candidates carry an
`admission` claim: zero for an address hint, or the independently owned binding's claim after
allocation observation or a router grant completes. That completed preparation permits one
fresh attempt even if the gateway granted the same port that failed earlier. Repeating a claim
cannot rearm it, and preparations at the same URL and certificate cannot overlap native
constructors. A competing terminal waits for the pending constructor's native outcome: readiness
or unused admission releases the tuple, while failure denies the same preparation and permits
only new allocation evidence. Retiring that terminal or its network visit removes its wait
without starting a constructor. The listener releases its exact unauthenticated reservation when that connection's
supervisor retires its registry ownership, even if lifecycle-event delivery must wait. A verified upgrade commits ownership under the exact
native connection id; a late proof cannot claim its successor, and authenticated ownership is
retained through cancellation. New evidence preserves every other failed attempt's record and does not reset
Chromium's IP/subnet failure penalty. The native constructor's readiness outcome
owns the claim, even if cancellation or channel setup finishes later. Graceful worker shutdown
continues processing those outcomes until the worker retires;
channel failure cannot turn a successful native handshake into a failed handshake, and a
started constructor cannot be refunded as unused. Retiring a started constructor detaches its
owner until native readiness settles, then closes it; cancellation cannot manufacture a failed
handshake. A handshake that succeeded
is not charged, so an endpoint whose path later died is dialable again. There is no retry timer
and no give-up. The session's one race is joined by whatever becomes dialable: the winner cached
for this daemon on this address first, then a manifest's public candidates, then its local
ones, a punched candidate once its punch outcome arrives, a local candidate once its permission
stops being denied. A live direct path is kept across a network change; if it dies, the new
network's endpoints are dialled then. A port-mapping lease or pinhole that lands minutes later
arrives in the next manifest. The core hands the host the proven address (`ObservedPath`) as
I/O, ahead of the dials the move sets off, so the page's dial admission starts the new visit
before it judges them; as host output it waited behind display frames, and a dial from the new
network was refused against the previous visit's reservation. A newer manifest retires only the
attempts and upgrade at endpoints it no longer offers under its certificate: a dial to an
endpoint it still names is the same attempt, and charging it would bar that endpoint for the
rest of the visit.

A dead direct path need not close: a phone that leaves the LAN, or whose radio slept, keeps its
QUIC connection open until the idle timeout, and every sealed frame would ride it until then.
Each heartbeat ping goes out on both providers (`IncumbentLink`). When the relay answers a ping
whose copy the adopted path carried, the adopted path has one RTO more to answer it; silence
past that retires the path: the client closes it, falls back to the relay, races again, and
sends `webtransport_direct_lost` `{temp_peer_id, mac}` on signaling, since a close on the dead path
never arrives. The MAC is the client direction of the session's traversal key over the notice
(`ClientSignal::direct_transcript`), as is `webtransport_admission_done`'s: the edge carries
signaling, and the daemon acts on neither notice without it. The daemon closes the session only while the registry still holds that exact
connection (`wt-pending-{connection_id}`), so a notice that crosses a successor's upgrade leaves
the successor serving.

Chrome from version 147 gates a dial to a local-scope address behind the `local-network` or
`loopback-network` permission, from workers too. The browser leaves local candidates out while
their permission is denied and joins them when it changes.

Two limits stand. A network change behind the same public IP changes nothing any signal can see.
The browser's IPv6 address stays unknown while the server has no AAAA record and the browser
reaches the edge over IPv4.

### The port-mapping lease

A `nat_map` candidate comes from one lease on the pinned WebTransport port
(`packages/merkur-traversal/src/portmap`). All three protocols are asked whether they
are present at the same moment, with requests that change nothing: a PCP `ANNOUNCE` and a NAT-PMP
external-address request from one socket bound to the egress address, and an SSDP search sent to
the first hop before the multicast group. PCP also probes its RFC 7723 anycast address,
`192.0.0.9`, on that same interface. This can reach a PCP service farther upstream than the
default gateway. The anycast endpoint receives PCP only; NAT-PMP stays at the first hop.
The first protocol that proves itself present is the
only one that maps, because miniupnpd serves all three from one table and an RFC 6886 delete
removes every mapping for the internal port. A gateway that speaks only UPnP therefore maps after
one SSDP and one HTTP exchange instead of after the datagram protocols' retransmission schedule.

Only the edge NAT's lease is published. The gateway's own external address (NAT-PMP's answer,
UPnP `GetExternalIPAddress` asked before `AddPortMapping`, PCP's assigned address) must equal the
STUN-observed reflexive address; otherwise the host is behind a second NAT, nothing is published
(`gateway:inner_nat`). A PCP mapping already made is deleted. If deletion is not acknowledged,
acquisition returns its cleanup identity and stops before another mapping can be requested.
The daemon transfers that grant and its tuple reservation to its cleanup owner; the native
client retains it with the owning socket through cleanup and quarantine. Rejected grants are
neither advertised nor renewed, and their tuple remains reserved through unacknowledged cleanup.
Fresh native maintenance evidence retries rejected-grant deletion; acknowledged cleanup permits
acquisition on that same live binding.
With no reflexive address, no cycle runs. UPnP errors 725 and 402 retry as a permanent lease;
718 retries through
`AddAnyPortMapping` on IGDv2 and at another unprivileged port on IGDv1, and the DSL Forum service
names are accepted. Nothing blocks on the lease: the candidate set publishes immediately and a
won lease arrives in the next manifest. One socket on `224.0.0.1:5350` receives NAT-PMP address
changes and PCP `ANNOUNCE`, so a gateway reboot triggers a fresh mapping cycle.
Renewal and deletion retain the selected server address and mapping nonce independently of
the route's first hop. A first-hop announcement cannot invalidate an upstream server's lease;
renewal checks that server's epoch. Anycast requires a cooperating PCP service on the path and
does not open an intervening NAT that the service does not control.

IPv6 has no NAT, so a `host6` candidate is dialable exactly when the gateway's stateful firewall
admits the browser's first datagram. The daemon asks for a pinhole with PCP `MAP` over IPv6 and
with IGDv2 `WANIPv6FirewallControl:1 AddPinhole`, probed together the same way. `scripts/natlab`
(`bun run test:natlab`) runs real miniupnpd gateways in isolated Linux namespaces. Its IPv4
mapping cases cover every protocol on, UPnP only, NAT-PMP and PCP silently dropped, and double
NAT. Its native IPv6 cases admit only the selected control protocol and require a control-driven
kernel pinhole on either peer before checked QUIC and sealed terminal traffic. Captures retain the
matching native grant and acknowledged deletion when the native owner closes. The PCPv6
cases wait for native renewal and post-renewal traffic; IGDv2 automatic renewal is tested through
the production maintenance worker with an advanced test clock. Independent gateway preflights
exercise acquisition, renewal, deletion and expiry separately from native session evidence.
IPv6 PCP discovery includes the RFC 7723 address `2001:1::1`, with the request bound to the
interface owning the global address. A PCP pinhole must retain that exact address and port.
A granted translation to another address or port is deleted rather than advertised as a
firewall pinhole. An unacknowledged deletion returns the same cleanup ownership as a rejected
IPv4 grant.

## STUN Responder

`apps/stun` answers one question, "what source address did this datagram arrive from", and only
for a caller holding a ticket. The daemon probes no public STUN server. Its answers are the sole
input to the daemon's NAT classification, so a forged answer could make a daemon believe in a
reflexive address it does not have.

### Tickets and silence

Every rejection drops the datagram silently, because a STUN error response would itself be an
amplification vector. A success response is never larger than the request that earned it.

Binding parsing requires the exact message length and a final full MESSAGE-INTEGRITY-SHA256
attribute. The parsed request borrows that tag and its authenticated prefix from the receive
buffer; verification hashes the original prefix directly, with its header already carrying the
authenticated length. Native peer checks use the same parser and verifier.

The server mints a ticket over the daemon's authenticated control connection with each `lease`
and hands over the per-ticket MESSAGE-INTEGRITY-SHA256 key with it; the daemon never sees the
deployment secret. `apps/server/src/services/stun-ticket-service.ts` issues and
`apps/stun/src/ticket.rs` verifies, pinned to the same test vector because a rejected ticket at
runtime is only silence.

| Bound | Value |
| --- | --- |
| Ticket lifetime as issued | `STUN_TICKET_LIFETIME_MS`, 90 s |
| Responder clock-skew tolerance | `CLOCK_SKEW_TOLERANCE_SECS`, 60 s |
| Longest expiry a responder accepts | `MAX_TICKET_LIFETIME_SECS`, 15 min |

The 90 s lifetime is what makes "a daemon that lost its control connection stops being able to
probe" true, since a replacement rides every lease renewal. Between server, daemon, and dataplane
the remaining validity travels as a duration, so a daemon whose clock runs ahead does not read
every fresh ticket as expired. The ticket blob itself carries an absolute expiry that the
responder compares against its own clock within the skew tolerance; an expiry further out than
any honest issuer would mint is refused, so a leaked key cannot forge a credential that outlives
key rotation.

### Mapping and filtering evidence

The daemon binds the WebTransport socket once and gives quinn sole receive ownership; a wrapper
extracts only STUN-shaped messages matching an outstanding transaction. Reprobes publish the
observed public IP **and port** of that live socket. Two distinct observer IPs are necessary
before mapping can be classified `endpoint_independent`.

An observer is evidence only when the probe crossed the NAT being measured. A mapping reported
as a private, shared (RFC 6598), loopback, link-local, or unique-local address means the
observer sits inside the daemon's own NAT realm, and the daemon discards it. A box is the
standing case: a responder on the box host is reached over the host's bridge, so the server
leaves the entries named in `BOX_HOST_STUN_OBSERVERS` out of a box daemon's list. Which daemon is
a box is recorded when its link token is minted for that box, not inferred from its name.
Startup accepts two to eight distinct STUN endpoints, each at most 64 characters, and requires
the box-host exclusions to leave at least one endpoint. These bounds match control registration.

Filtering is tested against the first observer, before any other observer address is contacted.
A response from a different IP and port proves `endpoint_independent` filtering; a same-IP
changed-port response proves `port_independent`; silence across two CHANGE-PORT attempts is the
one negative verdict, `port_dependent`. Changed-port answers come from a **change-only**
responder port (`MERKUR_STUN_CHANGE_PORTS`) that is never listed in `STUN_SERVERS`: on a
conntrack NAT an unsolicited reply from a port the daemon later probes is tracked as a flow
first, the probe collides with it, and an endpoint-independent NAT reads as symmetric. Filtering
never suppresses a candidate.

## Tunnel Sessions

Every session states its purpose in the issuance request and the resume request
(`merkur_wire::tunnel::SessionPurpose`), and the server carries it to the daemon in the
`session_start` offer. A `terminal` session is what this document describes everywhere else. A
`tunnel` session is the same session, established, rebound and resumed the same way, that never
reaches the terminal: the dataplane schedules it no snapshot, display work, digest, link table,
terminal events, `merkur open` requests, prompt anchor, input-routing word or geometry state, its
Noise transport seals nothing on the PTY or display channels, it drops the session's PTY and
display-acknowledgement frames, and its control lane admits only heartbeat pings and pongs,
disconnects, transport hints, upgrade acknowledgements, carrier announcements and flow
releases. A node never
changes purpose: an authentication whose node holds a peer of the other purpose is refused, and a
resume answers `lineage_held` only for a lineage of the requested purpose. A tunnel peer is retained across a
carrier loss once its genesis opened a rebind lineage, where a terminal peer needs an initialized
display cache. The purpose grants nothing: both purposes authorize the same delegation for the
same machine, which is why it rides the server's offer and not the capability.

A tunnel session carries flows (`session-wire-spec.md` §13): forwarded connections to loopback
TCP listeners on the daemon's machine, commands its user's login shell runs, as `ssh` runs
them, with their input, output, errors and exit carried as an exec stream (§13.7), and SSH
connections to a server the daemon starts per flow (`merkur-dataplane ssh-session`). The dataplane's tunnel hub (`merkur_tunnel::daemon`, run
by `apps/daemon/dataplane/src/tunnel.rs`) owns them, and nothing a flow carries passes through
the session owner. When a tunnel session's Noise transport installs, the owner authenticates it
with the hub, which supersedes the delegation's earlier tunnel session (its keys admit nothing more, and it is
sent `TUNNEL_SUPERSEDED`, on which its client disconnects it) and takes the session's
`TUNNEL_READY`, its first CTRL message, sent on every interactive edge carrier the authentication
links. Flow segments ride the interactive edge carrier: its reliable
acceptor hands every `0x48` stream to the hub as it reads the preface, and each flow's daemon
segments follow the carrier of its newest client segment. The hub holds every flow it accepted
until the client's `FLOW_RELEASE`, and closes a flow's TCP connection cleanly only when both its
directions ended, aborting it (RST) otherwise; an aborted exec kills the command's process group.
A command runs on pipes, or in a terminal the dataplane opens and the flow alone reads and writes,
without blocking; at most 64 commands run in terminals at once. Its flows share 256 MiB kept for resending and 256
MiB of windows granted past the 256 KiB every running flow is granted at its start. On the client,
the local session agent (`merkur-tui agent`, [processes](processes.md)) holds one tunnel session
per machine; `merkur forward`, `merkur exec`, `merkur ssh` and the `ssh-proxy` behind `ssh
<machine>.merkur` reach the machine through it.

On a box, the dataplane reads the box user's TCP listeners from the socket `--ports-socket` names
(`MERKUR_PORTS_SOCKET` in the box's daemon unit), which `merkur-dataplane port-watch` serves, and
tells every tunnel session the set as `PORTS` (§13.6) after its `TUNNEL_READY` and at each change:
a wildcard listener at its family's loopback, a loopback one at its own address, one bound to
another address not at all, the lowest 256 of them. The agent keeps a tunnel session open to each
online box of the account and serves each listener at `localhost:<port>` and at
`<port>.<box>.localhost` ([processes](processes.md)).

## Logical Channels

Every frame between browser and dataplane belongs to one logical channel. Ids live in
`packages/shared/src/transport.ts` (`TRANSPORT_CHANNEL_ID`) and
`packages/merkur-wire/src/protocol.rs`, which the dataplane and the native client share; the edge
reads only a stream prefix's two class bits (Stream framing) and copies the channel id without
interpreting it.

| Id | Channel | Carries |
| --- | --- | --- |
| `0x00` | Signaling | Plaintext, reliable: capability, delegation proof, ML-KEM authentication, signed daemon response, Noise bootstrap, path-management JSON |
| `0x01` | PTY input | Noise-sealed `input_run`s of input records and the inline 8-byte input ACK, on the datagram lane, and on the reliable stream too when no datagram holds them or the path has lost something. The ACK is sent only for input no display frame states within `ECHO_WAIT_MS` (5 ms) |
| `0x02` | Control | Noise-sealed heartbeat pings and pongs, as datagrams or, on a path that has lost something, reliably too; reliable resize, geometry ownership, display resume/resync, session control and typed terminal title/bell/notification/clipboard events; the pong's RTT-sample copy is a datagram |
| `0x03` | Display datagram | Low-latency sealed row deltas with FEC repair |
| `0x04` | Display commit | Reliable sealed snapshots, jumbo rows, and repair |
| `0x05` | Display ACK | Sealed selective datagram acknowledgements; the same body rides control when reliable delivery is needed. Its short datagrams carry input runs too |
| `0x06` | Data-attachment handshake | Plaintext kind and 16-byte nonce on each data connection, matched to a post-Noise claim on signaling |
| `0x07` | Graphics content | Finite one-transfer streams of sealed image content, keyed in the independent content domain ([graphics](graphics.md)) |
| `0x08` | Tunnel flow | A tunnel session's flow segments, each sealed under its own key in the flow domain ([wire spec](session-wire-spec.md) §13) |

A datagram whose first byte has its high bit set is a short one: it carries 7 bits of its counter
there and names no channel ([wire spec](session-wire-spec.md) §7.5). From the daemon it is a
display datagram, from the browser a display ACK or an input run.

An `input_run` is `base_seq:u32 | count:u8 | flags:u8 |
[position:u32 | kind:u8 | intent] | shadow_modelled_bits | entries`; `flags` bit 0 is the
retransmit mark, bit 1 asks for a reliable answer, bit 2 says a geometry
intent follows it, and every other bit is rejected. The browser encodes a run straight
from the input ring's held slots into the Noise session's output buffer and never holds an
owning copy of a keystroke. No timer stands between a keystroke and the wire. The one timer on
the input path is loss recovery for the last run before a pause (`merkur-client::input_retry`):
while typing continues, each run re-sends every unacknowledged entry, so the timer fires only
after the keys stop. It waits 1.5 × the input-ACK round trip (at least 40 ms) and backs off from
there. Each run also goes on the reliable stream at once, in full from the first record that stream
has not carried, from the session's first sign of loss: a display ACK that names a hole or a
recovery, input that went unanswered, or a carrier that ended with input held. Before that the
stream carries only what no datagram holds, a paste for one, and an answer that lets the datagram
reach a record nothing has carried yet sends it at once. (A key's own copy doubled what
typing sends and helps only when a lone key is lost; the first such key waits the timer.) Until
input has timed a round trip the timer uses the pings', so a session's first key is not sent
again before its answer could come. The round trip is sampled by Karn's algorithm: a sample is voided once its input is sent
again, and the backoff holds until an unambiguous sample lands. Idle retries and carrier-loss
replays set the retransmit mark so an already applied duplicate requests a replacement ACK.

Resize (`MSG_TYPE_RESIZE`) carries
`cols:u16 | rows:u16 | seq:u32 | cell_width:u32 | cell_height:u32 | geometry_generation:u64`.
Each PTY has one geometry owner: `geometry_claim` (`0x3b`) observes, claims a vacant terminal, or
transfers ownership when the supplied generation still matches, and `geometry_state` (`0x3c`)
reports vacant, owner, or observer. The focused browser window claims ownership when its geometry
changes and when it gains focus, so the shell fits the window being typed into; observers keep
the canonical grid. Before an authentication's first `geometry_state` a focused client takes
ownership at generation zero, which the daemon honours as a take as of that authentication, so
no round trip passes before the machine has its size. A client also takes ownership on the
user's request, as `Ctrl-\` `f` does in the terminal client.

A command typed after a resize runs at the new size. Every claim that carries a viewport, and
every resize, is a geometry intent: it travels on the control lane, and the input typed after it
waits for it. The client's newest intent rides every `input_run` (flag bit 2) with `position`,
the wire sequence of the first record typed after it, until that record is acknowledged; an
authentication's first intent takes the position of the first record still held, ahead of input
carried over from the last daemon. The daemon admits no record from `position` until the intent
is applied (`settle_geometry_fences`), and records before it reach the PTY first: the ordering
SSH gets from carrying window changes and keystrokes on one channel, without a hold or a round
trip. Each intent carries the client's viewport serial, so the control copy and the run copy
apply once (`geometry_intent_seq`), whichever lane delivers first. A newer intent supersedes an
older one at the older position, so input typed between them meets the newer viewport early,
never late. A host that knows no cell pixels states both cell metrics
as zero. The PTY's pixel extent is then zero, the operating system's "unknown", and the daemon
places no image until a viewport states them; a single zero metric is refused.

## Input Records

The browser never decides which bytes an application reads. Every entry of an `input_run` is an
**input record**, a description of what the user did, and the dataplane encodes it against the
terminal it owns at the moment the record is admitted (`admit_user_record`). The modes that
decide an encoding (Kitty keyboard flags, DECCKM, DECKPAM, `modifyOtherKeys`, bracketed paste,
mouse and focus reporting) reach the browser a round trip late, so a browser-side encoder would encode in
the wrong mode during exactly that window. The layout is pinned in
`packages/merkur-wire/src/input_record.rs` and `packages/protocol/src/input-record.ts`:

| Kind | Record | Carries |
| --- | --- | --- |
| Key `0` | head, key, `[mods]`, `[ext]`, `[shifted]`, `[base]`, `[text]` | Press, repeat, or release; Kitty key number; modifier bits; shifted and base-layout keys; the text typed when not implied. A plain letter is two bytes |
| Text `1` | head, UTF-8 | An IME commit or on-screen insertion |
| Paste `2` | head, UTF-8 | One complete paste, bracketed by the daemon when the application asked, with every ESC removed |
| Mouse `3` | head, button, column, row | Press, release, or motion; SGR, UTF-8 (1005), or X10 as the application enabled |
| Wheel `4` | head, count, column, row | Wheel buttons under mouse reporting, or cursor keys on an alternate screen with alternate scroll |
| Focus `5` | head | This browser's window gained or lost focus |

A malformed record rejects its whole run before any PTY write. Keys follow Kitty's reference
encoder, and the encoder writes straight into the PTY write payload, so decoding, encoding, and
queueing a key allocate nothing. Releases, bare modifiers, and focus changes are never dropped;
while the mode word says they encode to nothing, the browser holds them in the input ring and
they leave in the same `input_run` as the next input, costing no datagram of their own.

The display header's **mode word** carries only the routing decisions the browser acts on,
derived by the daemon (`encode_terminal_mode`):

| Bit | Meaning |
| --- | --- |
| `1` | Pointer presses go to the application |
| `2` | Drags are reported |
| `4` | Hover is reported (any-motion tracking) |
| `8` | The wheel goes to the application |
| `16` | Alternate screen (resizes without reflow) |
| `32` | Prediction grant |
| `64` | Key releases encode to bytes (Kitty flag 2) |
| `128` | Bare modifiers encode to bytes (Kitty flag 8) |
| `256` | Focus changes encode to bytes (DECSET 1004) |

The bits only gate what the browser sends: a word one frame stale costs a record that encodes to
nothing or a click that selects, never a wrong byte. While image validation holds a synchronized
update's drain and no header may leave, the routing and input-report bits travel alone on the
control lane as the input-routing word (`MESSAGE_TYPE_INPUT_ROUTING`, `0x3d`, bits `0x1cf`
only), which names its display position so the terminal worker applies it in order with the
frames around it. Focus is reported for the terminal, not per browser: focus-in when the first
attached browser gains focus, focus-out when the last one loses it.

## Display Codec, Compression, And Recovery

This section is a summary. The normative rules (idempotent datagrams, advisory presentation, the
selective ACK, when the owner loop sends a state, compression, the wrap bit) are in
[`docs/display-invariants.md`](display-invariants.md).

The codec version is 44; `merkur-codec` (`packages/merkur-codec/src/lib.rs`) has exactly one integrated version and every side of the wire moves with it.

Display frames use `merkur-codec` with a 1100-byte application datagram ceiling. A frame has two
forms. Staged, in memory on both ends, it has an 18-byte stream envelope (type and flags, a
32-bit body length, sequence, generation, input sequence), a fixed 55-byte frame header that
every reader patches and parses at fixed offsets, and headroom. On the wire its header is compact
(`packages/merkur-codec/src/wire.rs`): routing fields at fixed offsets, the grid geometry,
cursor and mode word packed into seven bytes, then varints relative to the frame's own fields,
and the closure digest, echo horizon and row predecessor only when they are not at their
defaults. A datagram is identified by its sequence number: its frame id is its `seq`, and a
presentation is named by its first member's. A frame its sequence number cannot identify, a
snapshot chunk or a reliable record (whose `seq` is zero), carries a fixed identity block
instead, so everything a router reads sits at a fixed offset. A typed echo's header is 34 bytes. The
body length is not carried: a datagram's length is its opened length, a reliable record's is its
stream framing, and FEC parity rebuilds it. The daemon writes the wire header into the headroom
at seal time, right against the body, and the receiver writes the staged header in the copy it
makes into its staging buffer, so neither end copies the body to change its form. Nothing in the
compact header depends on another datagram or on receiver state, and it is the form that retention,
parity and reliable delivery keep. Under the seal of a short datagram the header is told against
one the browser acknowledged (Headers told against acknowledged ones, below). Packing plans each flush against
a header reserve (`merkur_codec::wire::header_reserve`): the encoded length of the flush's header
with every field stamped later at the widest the flush allows, so no later stamp can push a
datagram past the ceiling it was planned for. Physical admission reserves each datagram's exact
length with its row predecessor already counted, and sealing refunds what an omitted predecessor
leaves. **One datagram is one frame**: every batch is framed and, when compression wins,
compressed on its own, so it is complete on arrival and can be decrypted, applied, acknowledged,
lost, or recovered without any other datagram. Each flush ranks rows into `Critical` (cursor rows
and changed cursor/mode headers, sent redundantly across live direct and relay paths) and
`NonCritical` (one admitted carrier, chosen by the prepared burst's complete delivery cost). Row
text is literal cell spans, which an MZ payload may tell against what earlier acknowledged datagrams
carried, exactly as they carried it; there are no mutable-grid row copies.

### Headers told against acknowledged ones

A small update is mostly header, and nearly all of that repeats. Between a frame and its seal,
`merkur_codec::link` codes the wire header against the header of an earlier datagram, as symbols of
a static model (`link_model.rs`) in one rANS stream, whose last state is the state of the frame's
own MZ payload. The reader rebuilds the exact wire frame, so parity, retention, staging and the
grid read what they always read.

- The reference is named by how many AEAD counters back it is, at most `REACH` (128). It is only ever
  a datagram the browser's ACK reported as received itself, neither rebuilt from parity nor
  possibly covered by a reliable copy.
- The browser holds the headers of the last `REACH` plus one replay window (1,152) counters. A
  datagram the window admits therefore always finds its reference: loss, reordering,
  duplication, a resync and a carrier change cannot make one unreadable. Both ends drop everything
  with the Noise session.
- A frame with no acknowledged datagram in reach is told against a fixed first header. A form the
  coder does not cover, and a counter 96 or more past the acknowledged one, go whole on channel `0x03`.
- A body of a few cells (`link_rows.rs`) is told against the frame's own cursor and the last cells
  that header's lineage wrote: a typed character is where it stands and which one it is. Characters
  go as plain bits, and the datagram is padded to what it takes with every plain bit set, and at
  least to `LEAST_BYTES` where it shows something, rows or a moved cursor. So the length of such a body
  does not tell characters apart. A space typed over a blank is a body like a letter's, because the
  daemon sends the cell although it did not change ([display invariants](display-invariants.md)).
- Beside the header go three things about the session rather than the frame: the screen check when one is due
  ([display invariants](display-invariants.md)), how long the input the frame first states was held,
  and the newest upstream counter opened.

The browser's own small datagrams take the same treatment (`merkur_codec::link::up`). A display ACK
and an `input_run` share lane 4, so either can be told against the other's. The daemon states the
newest counter of that lane it opened in the display header, each time it has moved 32; no two
stated counters share a block of 32, so a datagram names its reference by blocks back. An ACK expects every
sequence since its reference to have arrived, at the rate the reference saw, and names the
exceptions. A run codes its base, count, flags and record lengths and sends the record bytes and
their modelled bits as they are, padded the same way. The reliable copies of both are unchanged.

The model is generated: `small_updates_train_link` (`display/small_updates.rs`) counts the symbols of
recorded sessions and writes the file. Changing a field's contexts changes the tables, the wire and
the codec version together.

### Wire, grid and screen

Three boundaries are deliberately separate: each datagram stands alone on the wire, the terminal
worker applies each accepted datagram to the authoritative WASM grid at once, and one bounded
presentation transaction decides what the renderer submits. Presentation metadata can never delay
or reject a grid mutation.

The browser host drains session I/O and viewer delivery independently. A receipt that arrives
while a drain's completed promise still owns its lane retains a pending request; retirement
hands that request to a successor drain. Neither lane waits for another packet to release
work already queued, and a retired session cannot restart a successor session's lane.

The browser acknowledges with a selective 128-bit bitmap anchored at the newest applied
sequence. A sequence is **lost** when it is unacknowledged with `LOSS_PACKET_THRESHOLD` (three) later sequences already applied above it,
which disowns its rows so the next flush re-sends their current content. Forward error
correction groups up to four datagrams and adds parity shards sized by the group's widest wire
frame; each shard leads with a two-byte length stripe, parity over the members' lengths, so a
rebuilt frame comes back at its own length.

Delivery is bounded by presentation. The same ACK carries the browser's cumulative display
grant: the terminal worker issues at most one per animation frame it is shown, plus one
immediately when a hidden view becomes visible. Outstanding grants are bounded by the largest
delivery loop observed in the carrier session and the measured network RTT. An output run is delivered as
produced for at least one presented frame and until the browser has acknowledged one of its
datagrams; after that it is admitted as new screen states only against an unconsumed grant, and
the daemon keeps applying PTY output in between, so a flood costs about one state per presented
frame, always the newest screen, instead of one per owner turn. Input-caused urgent frames,
input-caused header-only feedback even amid blocked bulk rows, a header change with no row waiting,
the clipped remainder of an admitted state,
overdue or selectively lost row repairs and snapshots
need no grant. Every datagram carries the demand serial its state consumed, the
demand-limited / demand-prompt flags the browser's controller reads, and the awaits-grant flag
that lets the viewer commit a paced state as it lands rather than at the next frame. A frame captured exactly at
an explicit synchronized-update end also carries the closure digest of the complete screen it
is (zero otherwise); the viewer holds that screen offscreen until its own grid digests to it
([display invariants](display-invariants.md#complete-screen-closure)). Every frame also carries
the scroll serial: the whole-screen scrolls the terminal had made when it was captured, wrapping,
with scroll-region scrolls not counted. The difference between two states is how far every row's
content moved up, so the viewer's cursor journal judges a step backwards in content, and a
submitted line's new prompt on the same bottom row is not one. Every frame also carries its
peer's echo horizon: the newest input the daemon had queued for the PTY when the terminal last
applied output before the capture. The advertised input sequence counts completed writes,
which precede the program's answer, so a frame captured between a key's write and its echo
covers the key; only the horizon says the grid cannot show that key's effect yet. A line
sealed by Enter is answered against it, so an echo still on the wire is not read as Enter
having rewritten the row. Generation and carrier
boundaries reopen the free delivery window until the replacement flight is acknowledged.

A frame that MZ (`merkur_codec::mz`) shrinks travels compressed, any other raw; the form of one that may
be a key's echo follows from whether it writes one cell or more. MZ tells the rows as
binary decisions on one rANS stream, each priced by a mix of what several contexts have seen. Both
ends start from the same trained model (recorded sessions through this pipeline) and teach it
with the same datagrams, those the browser acknowledged, so no model crosses the wire. A payload
names the newest datagram its state considered and the ones left out before it; the browser holds
what it received until a payload says what became of it. A frame whose state the browser cannot reach is refused
like a lost datagram: it is never acknowledged, its rows come again, and it never calls for a
snapshot.

A carrier swap keeps the display generation, the sequence space, the browser's grid, and the
model MZ frames are read against: it is the same screen over a different pipe. The daemon retires only what the dead
carrier held and disowns every outstanding send at the boundary rather than waiting for an
acknowledgement that cannot arrive. What does not survive is the Noise keys: rebind is a
transactional key cut committed at the successor's final Noise message.

## Security And Correctness Invariants

- Session capabilities are validated in the Rust dataplane, never in Bun orchestration.
- Before any terminal payload is accepted, all of these must succeed: the control-offer match,
  the server capability, the root-signed daemon binding, the root-signed browser certificate,
  the delegate session proof, the revocation check, both daemon identity signatures
  (`daemon_signature` and `p256_signature` over the same transcript), ML-KEM completion, and
  Noise.
- Plaintext signaling contains neither the daemon identity seed nor any reusable terminal key.
- Capability `g` and the delegate proof bind the exact browser delegation to the one-use KEM
  request; the delegation-authorization digest is in the daemon-signed response and its KDF input.
- Noise prologues bind session id, canonical `daemonId`, and the request transcript, so no
  handshake message can be replayed across sessions.
- Stream and datagram nonce spaces are disjoint and replay checked. Each per-lane send counter
  travels whole in five bytes, so it is read back exactly; it accepts its final 40-bit value once
  and then fails closed, and it never wraps. A session whose lane sealed its last counter is
  retired: the daemon's heartbeat tick parks it for resume, and the browser treats it as a lost
  incumbent, so the next carrier agrees fresh keys.
- Fresh issuance, session, nonce, ML-KEM keypair, delegate proof, and Noise handshake are
  mandatory for every edge signaling authentication and every reconnect that is not a rebind. A
  rebind keeps the issuance and session id but still runs a fresh ML-KEM exchange and Noise
  handshake, authenticated by a chaining secret under a bounded window, signed authorization epoch, and
  generation cap. Direct admission proves the separately derived upgrade key with HMAC-SHA-512
  and cannot bypass the end-to-end gate.
- Rebind is a transactional key cut. A tentative successor is built beside the incumbent; a bad
  proof or abandoned attempt disposes only the tentative state. The daemon commits when message 3
  authenticates, in one owner-loop turn that retires the predecessor direct path, applies the
  carrier boundary, installs successor Noise, and emits a fresh direct offer.
- A fresh authentication that resumes a retained display applies the same carrier boundary,
  whether the daemon parked the peer or still held it for a rebind: no preparation, repair set,
  row attempt or carrier block read from the dead connections survives into the successor. A
  carrier's block belongs to the connection it was read from, so display is held only while
  the connection serving that carrier now is blocked.
- A browser leaving a splice demotes the slot to half-paired; the daemon holds its tunnel
  quiesced for the rebind window. The daemon losing its own edge tunnel arms the same window,
  and the all-paths-down liveness sweep classifies before it parks, because a blackholed tunnel
  never produces a close event.
- Recovery starts from evidence; only proof displaces a carrier. Candidate proof traffic coexists
  with the incumbent, and only an authenticated commit acknowledgement authorizes browser
  publication. A late incumbent packet cannot roll back a final flight already sent.
- Both WebTransport servers await the full QUIC handshake before sending HTTP/3 SETTINGS. Neither
  0-RTT nor 0.5-RTT data is used; the rationale sits beside `IncomingSessionFuture::new` in
  `packages/wtransport-patch/src/endpoint.rs`.
- The daemon persists signed delegation tombstones before acknowledging them. Offline or
  coordinator-suppressed delivery is a documented revocation-delay limit.
- The edge never parses terminal frames or owns terminal keys, and each replica owns its address.
- The server remains outside the display, ACK, resync, FEC, and input hot paths.
