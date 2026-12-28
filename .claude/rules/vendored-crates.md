---
paths:
  - "packages/*-patch/**"
  - "Cargo.toml"
  - "Cargo.lock"
  - "apps/edge/**"
  - "apps/daemon/dataplane/**"
  - "packages/term-wasm/**"
---

# Vendored `[patch.crates-io]` crates

`packages/alacritty-terminal-patch`, `packages/vte-patch`, `packages/wtransport-patch`,
`packages/quinn-patch`, `packages/quinn-proto-patch`, and `packages/fontdue-patch` are
applied via `[patch.crates-io]`. Each keeps upstream's edition and `rust-version`
declaration; do not "harmonize" those away. The comment in `Cargo.toml` says why the
transport patches are deliberately not workspace members; read it before moving them.

- `vte-patch` exists for the batched printable-run hook (`Perform::print_str`,
  `ansi::Handler::input_str`) upstream lacks; both carry only printable ASCII runs, which
  the parser's one classifying pass over ground text finds (every other character comes
  through `print`/`input`), and both default to the per-character loop. A CSI, OSC or DCS
  that follows ground text in the same read is parsed in an out-of-line slice pass with the
  per-byte table's semantics. Ground text and those passes live out of line; the big advance
  loop is left alone, because any arm added to it reshuffles register allocation and slows
  escape-heavy streams. VTE also owns synchronized-output completion/deadline
  evidence and canonical shell-boundary callbacks below application buffering. Never
  restore a parallel raw ANSI scanner for speculative authority: its semantics diverge on
  C1, cancellation, compound private modes, and OSC termination. Fresh canonical boundaries
  invalidate the prior kernel sample even when their active/authenticated bits are
  unchanged. Terminal-semantics fixes belong here, not in a fork of the call site. Move
  `vte-patch`, `alacritty-terminal-patch`, `term-wasm`, and the lockfile together or not
  at all.
- `wtransport-patch` awaits the QUIC handshake before H3 SETTINGS (never in
  0.5-RTT), exposes exact batch datagram capacity, performs atomic
  non-dropping datagram admission, and receives by pulling datagrams from Quinn
  (`receive_datagrams` fills the `DatagramBatch`'s existing slots; `receive_datagram`
  supplies one slot), with no worker channel. `tls::crypto_provider` is the provider of every
  endpoint and of each process's other TLS clients, and offers X25519 and P-256 only: rustls
  ranks P-384 first, and a browser sends no share for it, so listing it costs every connection
  a HelloRetryRequest round trip. Together with `quinn-patch` it carries shared
  ciphertext plus a carrier-local prefix to packetization without an envelope copy. Under
  `cfg(merkur_sim)`, which only the simulator's generated workspace sets (`tools/sim`),
  `Endpoint::client` and `::server` take their socket, runtime and packet-number seed from
  `endpoint::sim` and never bind the host's network. Move it, `apps/edge`,
  `apps/daemon/dataplane` and the lockfile together.
- `quinn-proto-patch` accounts for every queued datagram entry, preserves accepted
  datagrams when a new admission cannot fit, and exposes the congestion controller's
  exact bytes in flight and pacer rate through `PathStats`; the display planner consumes
  those values together with RTT, loss, MTU, and send-buffer occupancy instead of
  inferring delivery from an application bitrate. A loss cuts the congestion window only
  when the lost packet was sent against a full window (`SentPacket::window_limited`);
  persistent congestion still collapses it. A packet declared lost that the peer then
  acknowledges is proven reordering: the path's packet and time thresholds rise to what it
  needed (time at most 2× RTT), `PathStats::spurious_lost_*` count it, `DeliveryState` and
  every loss consumer report `lost_packets - spurious_lost_packets`, and its stream data is
  acknowledged, so a queued retransmission is dropped (`SendBuffer::ack` returns the bytes
  it newly acknowledges; an original and its retransmission can both arrive).
  To a peer that names no count by ACK_FREQUENCY (every browser), an ACK leaves at once by bytes
  (`ACK_AT_ONCE_BYTES`), so keystroke-sized packets wait for `TransportConfig::max_ack_delay` or a
  packet to ride in. That delay is advertised, and both browser-facing endpoints raise it.
  A receive stream can carry its own window (`RecvStream::set_receive_window`, and
  `Connection::set_stream_receive_window` in `quinn-patch`): the edge sizes each flow segment's
  stream to what its destination drains; a window set below what was granted adds nothing
  until reads catch up, because sent credit is never withdrawn.
  It implements
  Careful Resume (RFC 9959, `congestion/careful_resume.rs`): a connection hands one successor
  on the same local and peer address the most bytes one window-bounded round delivered
  (`take_careful_resume_observation`, capped by its window), and the successor
  (`careful_resume`) jumps to half of it once its own backlog exceeds its whole window, paced,
  then keeps or retreats from the jump as the RFC's phases decide.
  `Controller::resume_window` hands each phase's window back; Bbr refuses it and never
  resumes. Its stream reassembly (`connection/assembler.rs`) is its own, not upstream's
  heap: contiguous data sits in a queue and data past a gap in disjoint runs, the nearest
  held outside the map of the rest. A frame is retained when it is at least 256 bytes and
  most of its packet, or when nothing is held where it lands; every other byte is copied,
  behind the queue or run it follows, or into offset-addressed pages when it follows none.
  What a stream holds is therefore bounded by the credit its frames spent, duplicates and
  gaps cost nothing more, no frame is refused, and nothing is compacted. An unordered read
  is given chunks in stream order. A merge takes upstream's assembler tests, never its
  assembler; a change to it is measured against the heap on in-order, reordered and
  lost-packet arrivals, where it is the faster on each.
  Move it with both Rust transport crates and the lockfile.
- `quinn-patch`'s connection driver never holds the connection-state lock across socket I/O,
  and mutating guards publish the connection's `DeliveryState` on release for lock-free
  reads (`Connection::delivery_state`, `is_closed`). Incoming datagram guards expose no
  outgoing state and unlock without rebuilding that projection. A reader on a latency path
  (the daemon owner, a flush, a quote) reads that view; `stats()` locks and stays for cold telemetry.
  Never move a send back under the lock or publish anywhere but at a release: the
  `driver_io` tests in its `src/tests.rs` fail on either. An `EgressHold`
  (`Connection::hold_egress`) stops packet construction, never admission, until its last
  release wakes the driver; `read_datagrams` takes a packet's buffered datagrams under one
  lock hold.
- `fontdue-patch` compiles glyph outlines on first use and caches them, preserving the
  rasterizer; eager full-font parsing stalled the Firefox display worker during
  post-first-paint style promotion. Move it with `term-wasm` and the lockfile. Its tests
  pin metrics and bitmap hashes from upstream Fontdue.
