---
paths:
  - "apps/tui/**"
  - "packages/merkur-client/**"
  - "packages/merkur-client-native/**"
  - "packages/merkur-wire/**"
  - "packages/merkur-edge-protocol/**"
  - "packages/merkur-authorization/**"
  - "packages/merkur-identity-seal/**"
---

# Client core

`packages/merkur-client` is the one client implementation. The TUI (`apps/tui`, binary
`merkur-tui`) and browser workers run on it, through native and WASM adapters respectively.
It is sans-IO: events in, actions out, `now_ms` passed in, randomness
through `Entropy`. No tokio, no clock, no socket, so it builds for wasm32.
`packages/merkur-identity-seal` owns native key custody, one `KeyCustody` primitive on every
platform: explicit label selection, chip-resident or chip-sealed keys, hardware signing and
locked secret memory. The daemon keeps its one-shot identity CLI and bounded signing worker in
the dataplane.

- The core holds no delegate key. Every session and renewal proof is a
  `Session::take_signature_request()` the host answers with `Session::signed`; the core
  verifies the signature under the certificate before anything leaves. The lanes dial
  while the host signs, so an enclave's milliseconds overlap the QUIC handshake. The WASM
  adapter answers in the same turn with its software key; the native driver signs on a
  blocking thread (`Task::Signed`). Revocations take the signer explicitly and run off any
  reactor that carries input.

`packages/merkur-client-native` is the tokio driver: OPAQUE, the account API, the
WebTransport carrier and the loop.

- Native direct traversal owns a wildcard UDP socket with a stable port per address family and reuses
  `merkur-traversal` with the dataplane. Only checked pairs may enter its direct race, and a
  pair carries the binding that checked it. Browser admission remains in its adapter: never
  make raw-UDP actions or native candidate publication a prerequisite for a browser session.
  Candidate/offer MACs, observation receipts and committed-lineage cleanup are authority
  boundaries; a NAT class or a claimed router lease never stands in for a verified check.
  Clear Quinn's source-address override so kernel route/VPN policy selects each packet's source and
  interface. Router-mapping metadata and wildcard addresses never supply candidate evidence.

- One implementation per wire fact. `merkur-wire` (channels, frames, input records,
  signaling) is shared by the dataplane and the client. `merkur-edge-protocol` (routing
  preface, splice events) is shared by the edge, the dataplane and the client, and stays
  serde-only so the edge links no session cryptography. `merkur-authorization` holds the
  records the daemon verifies and the client signs. Change a contract in all of them in
  one commit.
- TypeScript record parsing stays pure TypeScript: Playwright fixtures and `merkur start`
  have no WASM realm. The Rust and TS sides are pinned to the same
  `packages/shared/test-vectors/`.
- The core's tests drive a `Session` against `test_support`'s in-process daemon, which
  answers as `session::auth_flow` does. Extend it rather than mocking the core.
- The viewer applies display frames through `viewer::DisplayGrid`, which term-wasm's
  `Terminal` satisfies through `term-wasm::client_grid::ClientGrid`. Native clients
  re-export that adapter as `NativeGrid`; the adapter builds for native and wasm32.
  The terminal worker's rules are its spec: port a rule together with its TypeScript test.
- The host numbers every input record from its own counter; `session::outbox` maps that
  onto the daemon's wire numbering and re-aligns it at genesis only. Every terminal frame
  carries the mapping it arrived under (`input_sequence::InputMapping`), so the viewer
  reads a display header's input coverage in the host's numbering. A record's modelled bit
  is revoked at every authentication.
- Input proves its own round trip: the emit arms the liveness deadline without a ping, and the
  display frame or input ACK that states it retracts it and samples the RTT, less the hold the
  frame states. A resend pings once per deadline, and a run whose second answer would come after the
  deadline asks for a reliable one (`Heartbeat::one_answer_only`). A ping is held to the same rule:
  a datagram asked again on the stream when its answer is late, or the stream at once. Input
  samples never reach a propagation floor. A resend's datagram goes out on both live carriers as one record.
- Every authentication, the first or a rebind's successor, fences the viewer with a new
  lineage. The viewer answers with its resume claim (`Output::Resume`), which the session
  sends as `DISPLAY_RESUME`. A rebound daemon holds its display until that claim arrives,
  then repairs only the rows that diverged, and the viewer holds the paint until they land.
- Speculative echo is a security boundary (rule `speculative-echo`): the host shows every
  record to `Viewer::input` before it sends it, and sends the answer as the record's
  modelled bit, exactly as answered. The viewer models only what the daemon's
  `record_is_modelled` honours, under the mode word's grant, with the terminal worker's
  barrier and trust rules. It re-examines a deferred verdict when a presentation commits,
  the event the worker's 18 ms grace approximates.
- Graphics: at each presentation commit that changes placements, the viewer projects the
  scene at the host's cell size (`viewer::graphics`, the port of `scene.ts`) and names its
  tiles. `session::graphics` asks the daemon for each tile it does not hold and reads the
  answer from a finite stream opened by `merkur-e2e`. It verifies the object with
  `merkur-graphics`' `TileVerifier` before `Action::GraphicsAsset` hands it over. Every
  authentication starts over, and the viewer states its scene again at the fence.
  While the host records performance evidence (`PERF_ENABLE`), the session tells each
  job's transitions as `Action::GraphicsJob`, an I/O action so its time never waits behind
  host output. A job is told whole or not at all, and ends in the session at `Published`;
  the browser's transport worker hands the asset over without waiting, and records `consumed`
  and `retired` once the terminal worker answers for it (`client_graphics_consumed`).
- Animations (`viewer::playback`) play the daemon's own
  timeline from its manifest, sampled on the daemon's clock, which each datagram heartbeat
  answer maps onto the host's (`Action::GraphicsClock`). The host reports the tiles it
  holds (`Viewer::set_graphics_resident`); a frame advances only once its tiles are held,
  and the next is fetched ahead. Quads name bindings, which each animation maps to its
  current frame's tile. Only a visible, moving timeline owns a deadline.
- `session::geometry`, the geometry authority, claims the
  machine's terminal size for a focused host's viewport. Every claim carries the viewport,
  so a grant and its first resize commit in one owner turn. Once its carrier is ready, each
  authentication takes the geometry at generation zero for a focused host with a viewport
  (as the browser's main thread replays its viewport at every `connected`) and acquires it
  if vacant otherwise. Each frame with a viewport is also handed to `session::outbox` as the
  geometry fence: every `input_run` carries it until the first record typed after it is
  acknowledged, and the daemon applies it before admitting that record, so a command typed
  after a resize runs at the new size. A host hands the session its viewport before any
  later input, never behind control credit.
  `Session::take_geometry` takes it on the user's request, whoever holds it; the TUI's
  `Ctrl-\\` `f` sends it (`Command::TakeGeometry`). A viewport states one
  cell's pixels only when the host knows them (`set_viewport`'s `cell`); without them the
  wire metrics are zero, the PTY's pixel extent is zero and the daemon places no image,
  so a host that shows images states them.
- The session opens and seals frames into buffers it keeps between frames. One it consumes
  itself (an input ACK, a heartbeat) returns at once; a host that has finished with an
  action's payload hands it back with `Session::recycle`. The WASM adapter presents a
  payload by taking its buffer and returning the one it replaces, so no frame is copied
  between the core and its host. The native driver's payloads leave its thread and are
  not returned.
- A host shows only what the viewer commits: `Viewer::present_now` after each drained
  batch (urgent state, and an early-closed transaction), `Viewer::frame` at each refresh
  (grants, held releases). Both return the release reason of a new presentation; the
  host draws term-wasm's presentation grid, never the applied one. A transaction the viewer
  drops uncommitted (a snapshot replaced its rows, a lineage boundary, the host's end) is
  told to a recording host as display trace stage 5, before anything the replacement
  applies; the browser records it as `presentation_transaction_discarded`, without which
  the report cannot account for the members it held.
- Browser main captures synchronous provenance through `input_admission::Mirror` in its
  existing authorization WASM realm. The SAB seqlock copies seven model words into its
  reusable destination; Rust owns local advance and the exact input frontier. No grid
  exists on main. A refused publication invalidates capture; authentication resets it.
  The terminal worker executes the command with its captured visibility bit and may revoke
  admission without delaying transport. `Viewer::prediction_command` shares the native model's
  exact authority and causal predicates; later trust never changes a captured key's visibility.
  WASM record input borrows reusable wiping ingress and erases the consumed bytes immediately.
- `session::direct` races the daemon's manifest beside the relay and adopts the winner
  after its authenticated upgrade; from then on every sealed frame rides the direct
  attachment. A lost path hands unacknowledged input back to the relay. A rebind retires
  the path and keeps what the network spent.
- A direct connection not yet adopted carries a handshake in the clear on its control
  stream: genesis, a rebind's flights, its own upgrade. The session sends those records as
  `Action::SendProof`, whose writer is the connection's own; `Action::SendReliable` on a
  sealed channel answers to its cipher lane's one writer across every carrier. A host
  hands over an inbound control record only when `Session::admits_control(conn)` says so
  and never works that out itself from readiness or the primary's credit: a rebind must
  not wait for the incumbent it replaces. Both hosts drain I/O before they hand a record
  over; that order keeps a handshake record ahead of the sealed ones on its stream.
- While editing: the crate's `bazel test //<crate dir>:unit`. Live sessions are CI's to prove:
  `tui-headless` in `test:e2e:transport` drives the built binary against a real splice, and
  `tui-direct` in `test:e2e:handover` proves a direct path.
