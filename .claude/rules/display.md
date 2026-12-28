---
paths:
  - "apps/daemon/dataplane/src/display/**"
  - "apps/web/src/terminal/**"
  - "apps/web/src/transport/browser-client-session.ts"
  - "apps/web/src/terminal-worker.ts"
  - "packages/term-wasm/**"
  - "packages/merkur-codec/**"
---

# Display path

Read `docs/display-invariants.md` before changing anything here; it is the contract, and
each rule records what broke without it. Tread carefully around per-peer display caches,
row hash baselines, `sent_datagrams`, ACK handling, resync, FEC, and transport path
health. The one-line versions:

- The authoritative grid is the daemon's; the browser is synchronized by snapshots, row
  deltas, ACKs, resync, and FEC. ACKs advance rows from the exact sent snapshots.
- A display datagram is a complete, order-independent, idempotent transformation; the
  datagram lane never carries a multi-chunk frame; a delta naming other dimensions is
  refused (`display_dimensions_mismatch`), never fitted.
- Presentation grouping is advisory in the shared client core; `END` alone never releases;
  complete, valid membership through END, a met closure claim or the paced close can use
  the existing early presentation opportunity. An unmet closure claim blocks every release;
  incomplete transactions retain their real-frame bound. There is no release timer.
- The daemon holds output on one clock: past a free run's opening, and between grants that came
  together, a state leaves one presentation period after the newest; damage is not an emit reason; write
  completions are confirmed before the read that echoes them is applied.
- A state past its run's opening, or, once the path has lost something, the first to state an input by rows or a moved cursor, sent with neither parity
  nor a copy, goes once more a period later, an input's no later than halfway to its re-send
  deadline, unless acknowledged or replaced. A repair earns no such spare and is
  no state of its run; a flush that repeats a row takes no part in an epoch declaration.
- An input waits `ECHO_WAIT_MS` for its echo to state it before a header-only frame or an
  input ACK does.
- The ACK is a selective 128-bit bitmap; loss is declared after `LOSS_PACKET_THRESHOLD`
  actually applied successors, never from sequence distance.
- A flush is bounded by the carrier's measured free datagram-buffer space, never a byte
  constant, with no inter-group pacing.
- MZ is the one payload codec: a frame it would not shrink travels raw. One walk (`mz/walk.rs`)
  codes, decodes and learns; its counts move within a frame and go back after it. Both ends start
  from the trained model and teach it with the same acknowledged datagrams, in order: a payload
  names how far that went and what was left out, and a state the browser cannot reach is a lost
  datagram, never a resync, whose count every display ACK reports. A frame never waits for an
  acknowledgement and never needs a datagram that was not acknowledged. What was learnt survives
  generations and resizes; a snapshot is datagram 0 of its generation. A retrained model
  regenerates the browser calibration fixtures and test grids (`packages/display-fixture`). In a
  frame that may echo a key (`MzPeerState::may_echo`) the cells up to the cursor, and the row
  above, are coded flat and kept with a mark: no context may price or count them, no cell of another
  such frame may be predicted from them (`Sight::Hidden`), and "as it was" is never said of a cell
  the cursor has been back to (`MzSender::since`). Its form follows from its cells' number and place:
  never let its length choose.
- A display header is told against the header of a datagram the browser acknowledged as received
  itself, never one rebuilt from parity (`merkur_codec::link`). The browser holds `REACH` plus a
  replay window of headers, so every datagram the window admits finds its reference; keep the two
  constants and `REPLAY_WINDOW_BITS` in step. The coder sits between the wire frame and the seal:
  nothing behind it may see its output, and a change of a field or its contexts retrains
  `link_model.rs`, regenerates `display-wire.json` and bumps `VERSION`.
- The daemon checks a settled screen once, with one hash; a browser answers a check that fails or
  that it cannot judge, never silently. A row sent again is no longer confirmed.
- One wrap bit per row on the row's final cell; `row_hash` digests it.
