---
paths:
  - "apps/tui/**"
---

# The terminal client (`merkur-tui`)

The session, the viewer and the native driver under it are the client core's (`client-core.md`).

- `merkur-tui headless` presents its undrawn grid as a 60 Hz display would, which is what
  keeps the daemon's grants flowing; `SIGUSR1` prints the presented grid's rows.
- The TUI requests every Kitty keyboard flag (31), SGR mouse, bracketed
  paste and focus reporting. `merkur_tui::host_input` turns the host's reports into the
  records the browser's `key-record.ts` makes from the same facts: the key, its shifted
  and base-layout keys, modifiers, event, and typed text, spelled by
  `build::key_typing`. Plain UTF-8 from the host is committed text. Raw CR, BS/DEL and
  HT are Enter, Backspace and Tab; other C0 bytes except ESC name control-key presses.
  A raw key ends the preceding text run. Ctrl-B passes to the remote session; Ctrl-\\
  belongs to the workspace, with a double press forwarding one prefix.
- `merkur_tui::composer` writes what term-wasm's `displayed_row`/`displayed_cursor` show
  (the presentation, with the visible speculative echo over it) as diff frames: changed
  cells, each cursor move and pen change the fewest bytes that are exact, a gap of up to
  three unchanged cells written through when shorter than a move, EL for a row's blank
  tail, one synchronized-output frame ending in `CSI 5 n`. Host entry resets origin mode,
  left/right margins and the scroll region, which those relative moves rely on. The
  host's answer releases consumption credit, since no host reports drawing. Changed state
  paints immediately on that credit; grant-only refreshes and viewer redraw/repair frame
  counts retain a 60 Hz maintenance cadence.
  A default colour stays the host's default; explicit colours are the daemon's RGB. OSC 8
  identities come from the presentation cells; missing
  definitions stay unlinked until their reliable control frame arrives. It reads a row only
  when what the row is made from has changed: term-wasm stamps each presented row with the
  commit that last rewrote its cells or links (`presentation_row_commit`), the session view
  adds the link table's revision, and a row under a speculative echo
  (`row_holds_prediction`) is read on every frame. An invalidated area or a new size reads
  every row. Its tests replay frames into alacritty and compare every cell and link.
- `merkur_tui::chrome` puts local screens through the same composer: sign-in, machines and
  dialogs paint escape sequences into an offscreen alacritty grid, and the host receives
  the changed cells. Local chrome never writes `ED`/`2J` to the host; tmux redraws a
  popup between pty reads, so a clear-then-repaint flashes blank. A remote frame
  invalidates the chrome; local chrome paints explicit RGB or the host default only.
- `merkur_tui::graphics` prepares clipped rasters in host pixels from verified tiles and
  sends the host only those. Uploads have process-wide identities and explicit Kitty acknowledgements. A complete
  prepared scene replaces placements together; tab hiding retains uploads, while closing,
  lineage changes and retirement delete them. Retirement also revokes viewer residency.
  Native encoded and raster pixels share a 128 MiB working-set budget. Tile decoding
  and pixel preparation run on a lazy worker; completion wakes the UI without a timer.
  Reservations follow live buffers through cancellation and completion queues.
- `merkur-tui connect` reads its password with echo disabled on a separately opened
  terminal device. The UI owns one outstanding consumed fence across screens; transport
  runs on its own reactor. Host writes keep their byte offset while input, output and
  viewer ACKs continue. Termios, alternate screen, keyboard and pointer modes restore
  on normal exit, lifecycle signals and panic. The actual stdin terminal device is opened
  separately; Darwin's reactor cannot register the `/dev/tty` alias.
- `SessionView` reserves the status row. An owner resize fences predictions before
  reflowing; an observer keeps canonical geometry and crops it to the host's content area.
  Cell pixels come from the host's window size or its `CSI 16 t` reply; a host that gives
  neither (a tmux popup) states a viewport without them, so the machine still takes its
  grid. The first screen holds until the host answers its first frame's `CSI 5 n`: replies
  are ordered, so by then the `CSI 16 t` before it is answered or never will be, and no
  session's first viewport precedes that fact. A window change keeps the last stated cell
  until the host states another. Remote modes route pointer reports, and reports over
  chrome never enter the remote terminal. The status row is written when its text or the
  host size changes, or when the content area repaints whole; the workspace reconciles
  each tab's presentation once per batch of queued driver output.
- The release check (`release::check`) runs beside a stored account's machine list; no
  session dials and no sign-in asks for a password before it answers.
- A password never travels in argv or the environment. `merkur-tui headless` reads it
  from standard input and refuses a terminal. `--edge-port` and `--relay-only` exist only
  for the e2e harness: its proxy gives each peer role its own listener, and the fixture
  keeps the TUI on the relay unless `FORCE_EDGE=0`, as `VITE_FORCE_EDGE` keeps the browser.
- `account_store::Store` serializes account tokens with a descriptor lock across processes.
  Refresh and durable publication run as one blocking task on its own reactor; cancellation
  cannot cut them between rotation and publication. macOS uses the login Keychain, one item
  named by the directory's canonical path; Linux authenticates encrypted tokens against the
  entire public profile. File ownership, private modes, and link counts are checked before
  reading. A changed delegation never reuses an older process's credentials. Requests use
  the access token the process last read or rotated, without the lock or the Keychain; a
  refusal reads the store again. Software
  custody is explicit; a pinned backend never changes. A record this build cannot parse or
  verify, or whose credentials or custody material are invalid (`InvalidData`), is removed
  with them and reads as signed out, so a cutover of the record or custody shape costs one
  sign-in instead of stranding every command.
- Host input events and native driver commands wipe owned input records on drop,
  including unread event batches and abandoned command queues. Paste decoding
  borrows a wiping buffer; it creates no unwiped temporary password string.
- Authenticated program open requests travel only on reliable CTRL. The session
  emits a typed request; a host acknowledges after retaining it. The TUI keeps a
  bounded per-tab queue, parses the HTTP(S) target again, and requires an explicit
  review and Enter before its cancellable task invokes the system opener. The
  task owns and cancels its child on exit, independently of committed account jobs.
  Receipts are compressed sequence intervals per daemon epoch and survive rebind.
