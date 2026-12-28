# Display Invariants

Normative rules the display path must keep. `docs/transport.md` (Display Codec,
Compression, And Recovery) describes the mechanism; this file is the contract. Every rule
below names, in parentheses, the failure it prevents.

## Authority

The authoritative terminal grid lives in the daemon dataplane. Browser display state is
synchronized via snapshots, row deltas, ACKs, resync, and FEC. Display ACKs advance rows
from the exact sent datagram snapshots, not from the latest terminal state.

Capture resolves named and indexed colours through the authoritative terminal's active
palette. Changes to cell palette slots invalidate retained visible captures before their
grid keys can reuse them; resetting a slot restores its compiled colour. Resolved RGB
travels in the existing cell fields, so receivers hash and present that same colour.

Only the authenticated controlling attachment may resize the shared PTY. Explicit claims
and compare-and-swap transfers issue a non-reusable generation; each resize must name the
current grant before its per-peer intent serial can advance. A compound claim validates
its complete first viewport before changing ownership and commits both without another
round trip. Observers preserve canonical row coordinates rather than locally reflowing
them to their window. Grant updates are fenced by the authenticated display lineage in
both workers; losing control requests a canonical snapshot to replace any local resize guess.
Browser focus and viewport changes drive authenticated claims automatically: an unfocused
observer does not claim the geometry when its own window resizes. A controlling viewer retains
its requested viewport across snapshots sent before the resize. Until a complete frame names
that viewport, its locally reflowed grid supplies neither resume row hashes nor screen
checks. The daemon's snapshot for a new viewport can arrive before the viewer's own resize
does; the viewer keeps its size, so when that resize lands it requests the snapshot again. A
geometry transfer retires that request and roots the observer in a canonical snapshot.

A semantic pause inside a synchronized-output drain leaves a partial authoritative
mutation. Display capture, hashes, snapshots and repair wait for that drain to finish.
The helper's exact capacity/completion event resumes the owner, as does the landing of a
removed source's release a waiting storage admission needs; no display timer polls the
held grid. Input ACKs, reliable editor-anchor revocation and the CTRL input-routing
word remain independent: that word carries only the mode word's routing and
input-report bits, never cursor, grid, alternate-screen or grant state, and sending it
makes the commit re-admit the whole header.

## A datagram is a complete transformation

A display datagram is a complete, order-independent, idempotent transformation of the
grid, and the datagram lane never carries a multi-chunk frame. Every batch is
independently compressed and self-describing. Entries carry literal cell spans and never
read another mutable receiver row: a conditional source-hash check cannot make a
cross-row copy commute with its source's writer. An MZ payload is not such a copy: it is read
against a model of what acknowledged datagrams carried, exactly as they carried it, which the
receiver keeps apart from the grid and never fills from the grid as it stands, so no
later writer can change what it reads (see [Compression](#compression)). `chunk_index`/`chunk_count` survive only
for the reliable lane's snapshots, where loss cannot occur. Losing one datagram must cost
the rows it carried and nothing more; a barrier above the unit of loss turns modest
datagram loss into a full-screen resync storm.

Only a snapshot carries grid geometry: a delta whose header names other dimensions is
refused by the receiver (`display_dimensions_mismatch`), never fitted by resizing the grid
around it. It is either in flight across a local resize whose snapshot re-roots
everything a round trip later, or corrupt, and the daemon re-sends whatever it never sees
ACKed.

## Graphics row authority

A row entry carries its complete graphics replacement, even when its text span is
partial. Absence clears graphics; no entry depends on another packet's mutable placement
definition. Raw and streamed decoders validate the full entry before
application. Descriptors participate in received row hashes and row ordering independently
of pixel residency. Eligible descriptors change only at the presentation commit.
Logical multi-chunk prevalidation also retains every graphics replacement under its
quota before the first chunk applies. Releasing a rejected frame refunds its reservations;
accepted chunks transfer ownership without a second descriptor allocation.
Prediction checks both received and eligible coverage. A local resize with either form
of graphics retains the authoritative layout until a geometry snapshot arrives.

Graphics descriptors require the memory-only patch flag. The transport owner latches
that policy across reconnects, discards pending snapshot persistence, and stops copying
snapshots for disk storage. Pre-graphics text writes already in progress may finish.
The daemon latches this policy on successful image publication, preserving it through
image deletion and terminal reset; query-only validation does not activate it.
Native capture shares the projector's canonical row encoding alongside its cells and digest,
but never its storage charge: the projector alone holds that. Both ACK provenance tiers and
snapshot baselines keep only the row's version, the process-local identity of one retained
row allocation, so late ACKs cannot substitute the latest terminal graphics and a row a viewer
never acknowledges holds no storage. The same bytes in a new allocation compare unequal, which
costs one conservative re-send; unchanged rows keep their allocation. A graphics-only replacement or
deletion sends one unchanged text cell plus the complete graphics set. Unchanged text-only
rows allocate no graphics storage. Header-only recovery probes preserve memory-only policy.
Grid attachments emit coalesced movement, scissor and retirement notifications; ring,
viewport and screen changes emit a remapping notification. The native owner consumes
these at parser/resize boundaries and invalidates placement dependencies. Retirement
occurs when a row leaves live history, independently of when its storage is reused.
The live projector replaces native rows as one admitted batch. Unchanged canonical rows retain
their existing owners; changed rows mark display damage. Aggregate projected graphics must fit
the receiver's snapshot staging budget after worst-case native text, links and chunk framing,
as well as its received/presented/replacement descriptor budget. Reproducible projection storage
is released before deterministic oldest-source eviction, and since no capture is charged, that
release returns all of it: a slow or silent viewer cannot make the projector evict an
original. Unicode placeholders are interpreted from the authoritative grid
before color resolution discards their IDs. A quota-owned sparse row index follows grid
damage, binds virtual prototypes and places each virtual parent at the minimum column and
line of its placeholder cells, as Kitty does. Contiguous slices coalesce; holes and
reordered coordinates remain separate. These fragments stack at z -1, just beneath text,
whatever z the virtual placement requested, and merge with direct and relative placements
in canonical stacking order under the same complete row admission. Placeholder glyphs and decorations are suppressed; explicit backgrounds remain.
Direct and relative placements use a persistent AVL index ordered by canonical stacking
key, with exact subtree row masks. Only invalidated dependency members resolve geometry;
row queries skip subtrees with no visible member. Updates retain admitted node storage and
invalidate both previous and replacement row intervals. Canonical row comparison avoids
republishing semantically unchanged results. Placeholder selectors have a quota-owned reverse
index, including references to absent prototypes. Scene edits rebind only rows referencing the
changed selector; grid edits update their exact reverse edges. Per-row origin contributions
resolve only changed virtual parents and invalidate descendants only when their origins change.

The terminal WASM exports only presentation-eligible fragments. Its revision travels in
the existing packed geometry state; text-only frames require no additional WASM call.
The export allocation has an independent lease bounded by admitted descriptor count.
Replacement frees old backing before refunding it, and an empty eligible scene releases
the export allocation and lease together.
The render owner selects one sampling level for all clipped rows of each placement,
splits at tile boundaries, and reserves the complete visible atlas demand before fetching.
If that exact allocation fails, it reduces resolution across the scene. Descriptor and
geometry bounds reject an unadmittable scene as a whole, never as a visible prefix.
Split quads carry destination edges: each row or tile boundary is computed once and the vertex
stage selects it rather than summing an origin and extent, so neighbours meet on one f32 value
and no seam pixel is covered twice or left bare (an origin plus extent summed in f32 split
fractional row boundaries).
Asset arrival changes texture mappings, not authoritative row state or terminal ACKs.
Images draw before explicit cell backgrounds, below text, or above text according to z;
cursor and local preview remain in the same terminal render pass.

An animated descriptor names an immutable manifest containing pixel roots and the native
playback anchor. A command publishes a new manifest under the existing scene fence; ordinary
playback does not mutate terminal rows or generate a display packet per frame. The viewer
samples elapsed native time through the shared WASM timeline. Every visible binding for an
animation changes together after the entire selected frame becomes GPU-resident. Until then,
the previous complete frame remains pinned and the outstanding frame retains its requests.
Geometry admission includes a complete successor's texture capacity for running timelines.
Cached frame changes reuse placement geometry. Hidden views cancel playback deadlines and
resample native time on return; they do not restart the animation.

Decoded bitmaps arrive directly between workers. Upload credit retires on the matching
terminal GPU submission; renderer identity and authenticated display lineage fence stale
completions. Atlas regions may be reused through ordered writes on the same GPU queue;
the backing pages remain allocated and charged across scene deletion. Device loss
rebuilds the same backend and reconciles demand through the memory-only encoded cache.

## Complete-screen closure

An application that brackets a redraw in synchronized output (`DECSET 2026` BSU/ESU) has
declared which terminal state is a complete screen. The daemon names that state by content:
`merkur_codec::viewport_closure_digest` is XXH3 over the grid dimensions, the cursor as the
header carries it, and every row's `row_hash`, the hash a screen check covers (below).
A capture taken while `TerminalState::completed_sync_update_epoch()` is nonzero (the latest PTY
application ended exactly at an explicit ESU; any later byte, a resize or a forced sync release
clears it) stamps that digest into the frame header of every frame it produces, header-only
frames included. Anything else, and any capture with a graphics projection or pending graphics,
carries zero. A graphics placement digest does not prove its image has arrived.

The claim is a property of state, not of a transport group, so it survives everything that
splits one redraw across the wire: physical clipping into a later turn, FEC loss answered by a
re-diffed repair under a new presentation id and new sequences, reordering, duplication, and a
clipped continuation. Each capture of the same terminal state names the same digest.

The terminal worker adopts the claim of the newest applied sequence only. A rowless K1 evidence
probe repeats its capture's claim because it repeats the header at a newer sequence. The hold
stays in place if the probe arrives before all the rows of a synchronized redraw.
Term-wasm applies rows and headers only from newer sequences, so a late older frame can neither
regress the grid nor revive an older claim. The claim is fenced to the terminal instance, carrier
session and local canonical mutation epoch it was noted against. A local resize or reset retires
it and the ordinary rules below own the transaction again. While a claim is current and the authoritative
grid does not digest to it, no authoritative commit happens at all: no deadline, END, pump or
urgent release, and `executeRender` cannot commit authority. Local renders (prediction
retraction, cursor) keep drawing the previous committed scene. When the grid digests to the
claim, the transaction releases as `closure-complete`: inside the current task when no GPU work
is owned, the renderer has capacity, no early commit has spent this frame's opportunity and no
control, resize, resync or prediction barrier is pending; otherwise on the first real animation
frame or GPU completion. Leaving an unmet claim restarts the ordinary frame count.

Holding pixels holds nothing else. Selective ACKs are posted on apply, lost rows return through
the grant-exempt repair admission, a clipped state finishes as a grant-exempt continuation, and
new states are admitted against grants the worker mints on animation frames, never on commits.
The only wait left is for rows that have not arrived: under loss the first changed pixel of a
synchronized redraw is later, the complete image is not. Output that does not end at an explicit
ESU claims nothing and keeps the advisory rules below; nothing infers finality from quiet time,
queue drain or row counts.

## Presentation is advisory

Presentation grouping is advisory. Browser and native viewers apply the same client-core rules. `presentation_id`,
`presentation_member_index/count`, `row_predecessor_presentation_id`,
`PATCH_FLAG_PRESENTATION_COHERENT`, and `PATCH_FLAG_PRESENTATION_END` let the terminal
worker hold dirty geometry for one bounded transaction, but they never gate decode, grid
application, selective ACK, loss, repair, or resync. `END`
alone cannot release a redraw: reordering can deliver another member after it.

Membership completion is scoped to the current renderer transaction: every group
attached to it must be applied through, and the newest membership-bearing group *of that
transaction* must have carried END. A group first observed after the transaction started
(a queued newer redraw, or a daemon re-send of identical rows under a fresh presentation
id) belongs to the next transaction and cannot move the goalpost, and a queued frame
never re-holds a transaction that already released. Advisory completion is evaluated at the
applying member. Complete, valid membership through END may commit as `membership-complete`
at the receive pump's presentation opportunity, even when the daemon holds another grant.
This proves a complete capture, not that an unsynchronized application finished its redraw.
Waiting for the worker animation callback can miss the composite an earlier submission
would reach; a subsequent state can then replace that capture before it is ever visible.
Incomplete membership and missing predecessors retain the frame rules below. A current
unmet complete-screen closure claim blocks this release, and a met claim takes precedence.

A paced transaction closes on arrival. `PATCH_FLAG_DEMAND_AWAITS_GRANT` says that when the
daemon sent the frame, it was pacing the run and held no grant to send a newer state. When
every group attached to the transaction is complete and valid (END aside) and the newest one
carries the flag, the transaction commits as `paced-complete`: no newer state of that output
leaves the daemon until a grant reaches it, whether the next frame issues it or one is already
in flight, so holding the state would keep an older screen up longer.
Whether an unsynchronized application finished its redraw in that capture is not on the wire
(the same bytes are a whole redraw or the first part of one), so a capture caught mid-write
shows as a local terminal shows its grid at vsync, until the next paid state shows the rest.
A capture that carries a closure claim is exact: the terminal applies a BSU/ESU update whole,
and closure outranks this rule. A synchronized application's capture carries no claim when a
read after its last ESU reached the terminal, including one that only opened the next update,
and is then shown like unsynchronized output. Both paced and membership completion commit
inside the current task under the closure gates above, otherwise on the first real animation
frame. The frame's own commit does not spend the early opportunity; an early commit does,
so a frame carries at most one of each. (Waiting for the frame could fold in only a state an in-flight grant had already paid,
and it left paced output a frame staler on screen than unpaced delivery. Letting
a frame-released commit spend the opportunity kept every later state on the frame rule for
good. Holding a continuing state for its successor bet that the successor completed a redraw:
it committed floods in pairs, one screen per two frames, and at a round trip of 50 ms held
about one screen in ten a frame for no evidence.)

A hold with no coherent pixels (a header whose row predecessor is missing) commits at
the applying member.

Missing or malformed advice never extends the frame budget. A 0/0 pair is a nonmember
(for example a K1 evidence probe), not a grid-validation failure. The authoritative WASM
grid advances before the visible WebGPU state. Isolated urgent changes commit at the
earliest viable opportunity. The daemon marks a one-row cursor-row change urgent when it is the
first changed cursor row admitted since new input: a keystroke's header-only advertisement
releases the prediction barrier before the shell's echo is even read. Neither that frame,
an unrelated background row nor a replay of the pre-input cursor row consumes the exemption.
When the cursor moves along its row over blanks and changes none, those cells are sent all the
same, as a new version of the row the browser has yet to confirm. The row counts as changed here and
for grants: a typed space, or one erased, is otherwise a frame without rows, and tells an observer of
lengths where words end. The row's hash stays what it was. (Asking whether the motion answers input
does not work: an echo can come before its input is counted, or after a later input was answered.)
This scheduling evidence cannot establish causality between arbitrary PTY output and input. An urgent row
renders at once even while the previous submission is unconfirmed, bounded only by in-flight
capacity. Meanwhile an incomplete coherent transaction releases at the
SECOND worker animation frame after its first coherent apply: one whole frame interval,
counted in frames the compositor actually delivered after the hold began. A callback
with a repeated or older counted frame timestamp does not spend another frame, but
completion arriving between callbacks can still release on that same frame. A callback
whose frame time predates the first coherent apply is the frame the hold interrupted,
not one it collected through, so it neither counts nor releases. Frame times and apply
instants come from one clock, the worker realm's monotonic timeline its animation frames
use. Epoch time rebuilt from `performance.timeOrigin` is not that clock: WebKit moves the
origin forward by every device sleep, and with applies stamped on it every frame after an
iPhone sleep predated its hold, so output froze for as long as the phone had slept while
input kept working. Telemetry converts the core's times to epoch time at the boundary. There is no timer and
no estimated period on the release path; a hidden tab that produces no frames simply
keeps holding, because the authoritative grid and selective ACKs advance independently
of presentation.

A render that returns no submission or throws retains its pending-display edge and
unconsumed presentation transaction. It never immediately reclaims the aborted mailbox
inside that render call. An unblocked scene retries on a real animation opportunity;
an existing hold or lost context retains ownership of its own wake. New display traffic
is not required merely to make an aborted scene pending again.

A physically admitted coherent non-END original leaves the peer owing an END; the
clipped remainder is re-selected on the next owner turn, bounded only by carrier
capacity and actual-refusal backoff. Only an admitted END or authoritative generation
reset clears the obligation; a collapsed no-diff state emits a positive-member
header-only END. Probes, parity and repair replays never open this state. Actual
zero-progress admission uses a separate bounded retry, and fresh critical input may
attempt immediately without allowing the same failed input to spin.

## The daemon holds output on one clock, the presentation period

The owner loop applies every PTY read the reader thread had already queued, then
flushes in the same turn; a "now" decision runs at the bottom of that turn, never
through a zero-delay timer rearm. The only waits on the flush path are refusal evidence
(snapshot backoff, zero-progress admission retry), a re-send deadline, which is never sooner than
the path's measured round trip except for a state's one spare (below), the wait of an input for its
echo to state it, and the end of the newest
state's presentation period. (On a path without jitter that deadline falls on the millisecond the
ACK is due and sometimes wins. One timer step more would avoid those sends, but a row with no spare,
such as the second write of a key's redraw, would when lost show that much later, up to a frame.)

That last one is a clock, and the only one that holds output back. It applies to a free output
run past its opening and to banked grants other than the last (below), where no event can
stand in for it: until the browser has seen a run, nothing it sends reflects that run, and an
owner turn already drains every queued read, so output going quiet is not an event either.
Waiting for a grant or for the newest state's ACK instead held a burst's last screen for up to
a round trip. Nothing is queued behind the wait: the state is captured when it leaves. The
input-caused cursor row, header-only frames (an owed END with no row waiting among them), repair
and snapshots never wait for it, and a key starts the run's opening again (below).

A row is repaired by its own re-send deadline. A header-only frame (a cursor move, the
`input_seq` advertisement a key that changes nothing visible leaves, an owed END) owns no
row, so the newest critical one carries the same deadline itself: unconfirmed past it, or
proven lost by an ACK, the header reads as unknown and the next flush admits it again; an
ACK that applies it retires the deadline. A lost one would otherwise stay lost for as long as
the terminal is idle, with the cursor and the browser's input barrier left behind it.

A display frame states the newest input admitted, so it is that input's ACK. The owner turn
flushes the display first and then sends an input ACK only to a peer whose pending one no frame
admitted states: one with nothing to draw to, or a display held by pacing, a carrier or a repair.
Neither that ACK nor a header-only frame states an input sooner than `ECHO_WAIT_MS` (5 ms)
after the program was given it, because its echo then states it: one datagram for a key, not two,
and one ACK. Shells mostly echo within 1 ms, vim and nvim within 2. The wait is counted from the oldest
input not yet stated, however many follow. The frame says how long the input was held, so round
trips read as they are; an input ACK does not, so the resend timer's sample may include the wait. An input stated
before is a resend and is answered at once, as is one whose peer has no display ready, or whose
grid or carrier is held. A key that draws nothing has its prediction barrier released that much
later. Input that asked for a reliable answer gets its ACK on the reliable lane
either way ([transport](transport.md)). Direct sends admit through the session the peer owns,
synchronously: no registry lookup, lock or await stands between the owner turn and the
connection's queue.

Damage is not an emit reason: `record_damage` marks the cursor row on every read, so a
read that changed no row hash, no header field and no advertisement, and owes no END,
puts nothing on the wire, every chunk an application buffers behind BSU included. Before
each parser advance, including every queued read in a batch and a continuation resumed
after image-worker work, the owner confirms queued write completions. A completion
arriving between reads must not be left behind until the next owner turn. The input
watermark records confirmed writes; it does not claim that arbitrary PTY output is an
echo of a particular input. The echo horizon bounds the other side: each capture carries
the newest input its peer had queued when PTY output was last applied, and no later input
can have been answered in that grid, however far the watermark has advanced. The two can
arrive in either order: the reader can hand over a key's echo before the writer has queued
that key's completion, so the echo's frame carries the older watermark and a header-only
frame raises it afterwards. A presentation commit's telemetry therefore records both the
watermark and the horizon of its members, and the latency report answers an input from the
first fenced pixels whose watermark covers it, or whose horizon covers it once an applied
frame has confirmed it, at whichever of the two came later.

## Row lineage and application epochs

A header/cursor may depend on a wholly unseen earlier row presentation even after its
END. The row predecessor references the last actually admitted row-bearing group; only
exact current-lineage ACKs or complete absolute replacement of all unresolved ancestor
rows discharge unseen-row risk. Header-only updates, parity, replicas and probes never
advance that row head. All members share one pre-seal predecessor, and predecessor zero
never cancels an active browser hold. Snapshot/generation reset roots the lineage.

An explicitly applied, tail-complete BSU/ESU update carries a daemon-local epoch that
records the application's own atomicity boundary and waives nothing. Each peer consumes
it on its first actually admitted current-revision original (all chunks for a reliable
snapshot), never on preparation, parity, probes or replicas. No-op epochs do not create
work, and normally applied unframed suffixes/updates cannot inherit old ESU urgency. This
scheduling evidence is not a wire dependency or permission to merge distinct completed
application updates.

## The ACK is selective

The display ACK is selective, not cumulative. It reports the browser's newest applied
sequence plus a 128-bit received bitmap anchored at it and counting down, and closes with the
browser's count of the times it could not reach the state an MZ frame names. A cumulative
sequence cannot describe a hole, so it would credit rows the browser never received.
The daemon resolves each sequence to applied / lost / outstanding / unknown, and declares
loss after `LOSS_PACKET_THRESHOLD` (three) actually applied successors: evidence, not
allocated sequence distance. Refused sends can leave ID gaps. The third applied bit is
computed once per ACK; unresolved unreliable attempts retain bounded re-send deadlines
even when a sparse later ACK cannot resolve them. Never infer loss or suppress those
deadlines from raw sequence displacement. Never-admitted trailing reservations may be
reclaimed only before original/probe sends while the exact reservation tip is still
owned. Retained history is bounded; eviction and age pruning use actual admission time,
not numeric map order across wrap.

Every ACK is a datagram. A copy goes on the reliable lane at once for a new generation, a sequence
rebuilt from parity and a durable grant, which nothing would restate, and every 400 ms while the
bitmap has a hole. With no hole a lost ACK datagram costs what it always did: the next one
restates it, or the row's own resend draws another.

## A settled screen is checked once

The daemon checks that the browser's grid is the one it sent with a single 64-bit XXH3 over the row
hashes of the settled rows (`merkur_codec::check::ScreenCheck`): those the browser has from
its snapshot or resumed grid, and those whose last datagram has had time to land. Rows still in
flight are left out and named.

- A check is due when a settled row is not confirmed. It rides in the display datagram that is
  going out (`Beside::check`), and takes a control record (`MSG_TYPE_DISPLAY_SCREEN_CHECK`) only
  when none is. A screen nothing changes costs nothing.
- A check in a datagram that is lost, or rebuilt from parity, never arrived; the next is due at once.
- The browser judges a check when its frame has applied, unless a later frame wrote a covered row.
  Rows that pass are confirmed at both ends. The browser keeps the hash each confirmed row had and
  goes on comparing its own grid with it (every `RECHECK_FRAMES` frames or `RECHECK_MS`), so damage after a check is
  found without another.
- A check that fails is answered with the hashes of the browser's rows
  (`MSG_TYPE_DISPLAY_ROW_HASHES`), and the daemon re-sends the rows that differ. So is one the
  browser cannot judge because frames changed places. The daemon then holds none of the
  rows confirmed. A failed check is never silent.

The check detects damage, not an attacker: everything it covers is already authenticated.

## Delivery is bounded by presentation

Output that outlasts one presented frame leaves the daemon only as screen states admitted
against client display grants, and each client issues grants at the rate its terminal is
shown. The native TUI limits composition to 60 Hz and waits for the previous host frame's
consumption reply before composing another frame; background tabs issue no presentation grant. Between grants the daemon keeps applying PTY output; the next admitted state is a
capture of the screen as it is then, never a backlog of intermediate states. (Without it a
flood filled the carrier with thousands of states per second the browser could never
present, and the user's own interrupt and its echo queued behind them.)

- An output run starts with the first output after at least one presentation period (the
  peer's reported period) of silence, once no paced state of the previous run is still
  unacknowledged. It is free until at least one period has passed and the browser has
  acknowledged a datagram its grants can follow, one sent with a grant banked or one that says
  there is none: before that acknowledgement no grant can reflect the run. The run's first state
  does not say that nothing is banked, nor does its repair; every later one does. (Most output is
  one state a run and needs no grant. A spinner that asked for one with each frame drew two more
  packets up for it, one of them reliable.) (Pacing a sub-frame burst by grants delayed its tail by a grant cycle and exposed it
  across frames; closing the window after one period at a long round trip left the run
  waiting a whole loop for its first grants.)
- A free run's opening leaves as produced: `ceil(network RTT / presentation period) + 1`
  states, at least 2 and at most 255: the browser's own grant window as if its bank were full.
  After it a state leaves no sooner than one period after the newest. (Sent as produced, a
  flood put about one state per owner turn on the wire for a whole round trip, for a browser
  that shows one per frame.) Output applied after new input reached the PTY starts the opening
  again, with one more state for each further key, so an echo drawn in several reads, or those of
  several keys, leave as produced; an echo of more reads than that waits at most one period.
  A burst that fits the opening and output slower than the display
  are never held. A longer burst's last screen can leave up to one period after its output
  stopped, so it can be shown one frame later than unpaced delivery would.
- A state sent after its run's opening, in a datagram with neither parity nor a copy, has one
  spare. Once anything of the session has gone missing on the path (an ACK naming a hole or
  parity's recovery, or input sent again), so has the first state to state an input by rows or a
  moved cursor, wherever in its run (its echo). What is still unacknowledged goes again one presentation period later, in the
  next state if one leaves by then. A repair, the spare included, earns no spare, because it
  carries the screen as it is then: a peer waiting for a grant would otherwise be sent a state
  every period. A flush of nothing but rows that go again unchanged is a repair and no state of its
  run: it takes no place in the opening and spends no grant. (Counted as a state, an echo's spare
  used up the opening of a short path, and the rest of that key's redraw waited a period.)
  (Pacing leaves few states, so a lost one, above all a burst's last, had no
  successor to cover it and waited a round trip. An echo's spare is the datagram its input would
  otherwise have been stated in, and a cursor key's frame has one too, or a watcher could count it
  apart from a letter's.) An input's spare leaves no later than halfway to the re-send deadline.
  (On a 10 ms round trip that deadline comes before the period ends, so the echo had no spare, and
  at 3% loss typing's latest echoes came 2 to 3 ms later than with the separate datagram.) Other
  states of the opening have none: they leave as unpaced delivery sends them, and a lone lost
  update that answers no input waits its measured re-send deadline. Healing that sooner takes a
  second datagram for every update. (On a path that loses nothing, echoes' spares
  and their acknowledgements were a third of typing's bytes down and more than that up. The first
  lost echo waits its re-send deadline, once a session. A burst has one spare, so it always has it.)
- Output that arrives in the free window while the next state is not yet due is owed one
  state, which leaves at the end of the period without a grant even if the window has closed
  by then. (Left to a grant, the last screen of a burst waited a loop.)
- Grants that arrive together are spent one per period; the last banked one is spent at once,
  which keeps a steady flood on the browser's frames. (Spent as output arrived, they went in
  a few turns and the daemon then waited a loop.)
- A free state spends a banked grant when one is there, so the bank is gone while delivery
  is unpaced anyway and the browser's grant clock is running when the window closes. (A bank
  spent only after the window went in one burst of superseded states, then waited a loop.)
  A paced run's final screen is captured at a grant, not at the moment its output stopped, which can
  deliver it a frame later than unpaced delivery; the browser commits that state as it lands
  (the paced close above), which in the closed-loop model puts it on screen when unpaced
  delivery would. Network loss, callback delays and the compositor's own deadline can still
  delay it.
- The grant is a cumulative per-generation u32 on the display ACK (datagram and reliable
  forms), max-merged by the daemon. Every generation opens with one implicit grant on both
  sides, and the browser restarts its sequence at every applied snapshot.
- The terminal worker issues at most one grant per animation frame, from the existing render
  and presentation callbacks after their display slice (never a loop of its own), and none
  while hidden. A hidden-to-visible transition requests one fresh state immediately and
  resumes per-frame refill without waiting for a prompt sample from the hidden-time run.
  It stops once `granted - seen` reaches `ceil(max(loop, network RTT) / presentation period) + 1`,
  where the loop runs on the worker's clock from the ACK that carried a grant to the arrival
  of the state that consumed it, sampled only from states flagged demand-prompt. The largest
  observed loop is retained until the carrier session changes; the measured network RTT
  seeds the cold window and a slower path. The window remains capped at 255. (Returning
  credit per applied state turns one burst into a burst every round trip; returning it per
  presentation after a burst leaves the pipeline at stop-and-wait; timing a grant from the
  frame that issued it counted the wait of a grant riding a later ACK as delivery loop.)
  Each visible environment signal re-arms retained render and presentation callbacks:
  WebKit suspension can clear its native worker callback list while JavaScript still owns
  those arms. Recovery does not depend on observing the hidden setter, which can coalesce
  with the visible setter before the worker processes it. Replaced callbacks cannot consume
  their successors, and neither repair membership nor GPU completion credit is reset.
- A hidden page submits no GPU work: the worker keeps applying state, its scene stays dirty,
  and the hidden-to-visible transition renders it. (On iOS a frame submitted in the
  background completes only when the app returns; the frame its completion submitted before
  the page was visible never returned from WebKit's synchronous present, and the terminal
  worker stopped with the transport still live: a stale screen, or "Connecting" until Retry.)
- Every datagram carries the demand serial its state consumed; grant-exempt frames repeat the
  newest one, and snapshots and evidence probes carry zero, which the browser ignores. A
  demand-limited frame (the daemon holds nothing banked) is owed one posted grant; once a
  limited state is also demand-prompt (it consumed a grant that found the daemon waiting),
  the browser posts one grant per frame until its window is full, and keeps doing so until a
  state shows the daemon holding credit again. Any other grant rides the next ACK and costs no
  packet. The owed grant and the one that fills the window travel the reliable lane too, and
  a refused post owes it again. (A lost final grant would otherwise leave both sides waiting;
  refilling the window after every limited state woke the compositor frame after frame for a
  daemon that had gone idle, tripling animation frames on a 1 Hz dashboard.)
- Work that needs no grant: a free output run with nothing banked, once its next state is
  due; input-caused urgent feedback, and the
  input-caused cursor row even amid rows waiting for a grant; input coverage and a header change
  that answers input after blocked bulk rows are removed; a state with no rows; the clipped
  remainder of an admitted state, restricted to rows it has not carried; repair of rows whose
  newest admitted send is unconfirmed past its re-send deadline or retired by selective ACK
  evidence; snapshots. A header change that answers no input while rows wait for a grant leaves
  with the paid state that carries them. (Typing latency is
  not a presentation question; a header-only state recovers by its own re-send deadline, not
  by row repair, so no grant may be spent on it; a lost window must recover without a grant
  the browser cannot know to send.
  Sent on its own, a flood's cursor moved on every PTY read, so every flush between grants put a
  header-only datagram on the wire, about 1,600 a second at 120 Hz and most of the downlink's
  datagrams, each showing the cursor over rows that had not arrived.)
- A peer waiting on its browser does not wake the owner loop: only exempt work and the due
  time of a held state do, and otherwise the grant itself is the wakeup. A carrier replacement, a new Noise session, a displaced carrier
  or rows disowned by a resync grant one state past the newest admitted one, and the browser's
  session fence forgets grants whose states were in flight; the browser adopts any serial past
  its own grant. Generation and carrier boundaries reopen unpaced delivery until an ACK
  sees the replacement flight, so the first replacement state does not leave a one-grant
  pipeline waiting another round trip.
- A state is marked as a continuing presentation (no END) whenever output advanced past it
  while it was prepared, whether or not its follow-up waits for a grant. In a free run the
  browser folds that follow-up in; a state that awaits a grant closes on arrival regardless
  (the paced close above), so there the mark changes nothing.
- `PATCH_FLAG_DEMAND_AWAITS_GRANT` is set exactly when the run's free window has closed, no
  state is owed and no grant is banked at the instant the frame is sent. Admission stamps a prediction; physical
  admission settles it, restamping a burst (and giving up its precomputed parity) when a grant
  landed or the window closed while it was encoded, and clearing it on a clipped prefix, whose
  remainder follows without a grant. The prediction almost always holds, so nothing moves.

## Flush is bounded by measured carrier space

A display flush is bounded by the carrier's measured free datagram-buffer space
(`Connection::datagram_send_buffer_space`), never by a byte constant. It is read from the
connection's delivery view, which every release of the connection-state lock publishes, so the
flush reads it exactly as of that release without taking the lock, from the direct session the
peer owns. The capacity
calculation includes each Quinn queue entry and HTTP/3 datagram header. Merkur's
patched WebTransport sender also performs a final atomic non-dropping admission,
refusing new work if another producer consumed the measured capacity; without it,
Quinn's dropping send could silently evict an accepted burst's head. There is no
inter-group pacing: the browser's receive queue depth is declared in `packages/shared`
above any burst the buffer can hold, so spacing has nothing left to protect and only
smears a redraw into a row-by-row sweep.

Reliable display commit is for snapshots, jumbo frames, resync/fallback, and repair
paths. Datagrams remain the low-latency default. A display frame is bounded to 2 MiB
on the wire and after decompression. The staged stream envelope carries a 32-bit body
length and a reliable record a 32-bit record length, so a reliable frame can preserve an
indivisible row beyond 64 KiB. WASM ingress,
raw validation and decompression enforce the same frame ceiling; aggregate
staging quotas remain separate.
The browser frame ring reserves two maximum aligned slots plus sentinel and metadata
space, ensuring a maximum frame fits at any empty-ring cursor without a wrapped payload
copy or an intermediate buffer.

An authenticated display lineage reaches the terminal worker inside the frame ring, as an
ordered fence entry the transport worker announces before it publishes: until the viewer
takes the announced fence, the ring discards every entry ahead of it unread, and the new
lineage's frames queue behind it. The transport publishes a lineage's fence before it posts or
reports anything under that lineage, and the terminal worker installs a published fence before
it handles a peer message or a control command; a geometry state or graphics clock stamped with
a fence it cannot install yet (its runtime still starting) waits for that fence. Nothing made
under a lineage reaches a viewer still on the one before. The transport never waits for the viewer to take a fence;
the viewer records the fence it installed in the ring, which is how the transport learns the
lineage is confirmed. A terminal worker that stops reading costs display and nothing else: no
carrier reader waits on the transport's display lane, so pongs and input ACKs keep arriving
while the lane is parked on the terminal (a full ring, an unanswered asset). What queues behind
the parked lane is bounded by flow control, not by dropping: a terminal that stops presenting
mints no grants, and sustained output stops at its free window without one.

## Row priority classes

The cursor row and a changed cursor/mode header are critical: they are encoded in their own
display frame and FEC domain, sent first, and replicated across every live direct and edge
carrier. The two rows above the cursor (`VALUABLE_PROMPT_ROWS_ABOVE_CURSOR`) and the bottom three
rows (`VALUABLE_BOTTOM_ROW_COUNT`) are valuable and ordered ahead of ordinary visible rows; when
not themselves critical they remain single-carrier traffic. FEC groups never span the critical
and noncritical domains.

## Compression

A compressed display body is an MZ payload (`merkur_codec::mz`), the one payload codec; a frame
MZ would not shrink travels raw, unless it may be an echo (below). MZ tells the rows as binary decisions on one rANS stream, each
priced by mixing what several contexts have seen of it. One description of a frame
(`mz/walk.rs`) is taken by the encoder, which is told each value, by the decoder, which reads it,
and by the learner, so the three cannot come to disagree. The decoder writes row-layout bytes for
the one row validator, into a reusable rows buffer. A compressed frame
(`DISPLAY_HEADER_FLAG_COMPRESSED_MZ`) holds the payload where the rows would be and does not say
how long they are. A payload whose stream does not end where the encoder began, or that does not
consume exactly its bytes, is corrupt (prevents a malformed payload decoding to a plausible
frame). Every computation that prices a decision is of integers, or of basic operations every target rounds
alike (prevents the daemon and the browser pricing one decision differently).

A row is told as items, each a cell or a run of equal ones:

- **Whole items are predicted first.** Five predictors each name the next item: the kept row the
  row has followed so far, the row it replaces, the row above, and what last came after the two
  items before, or after the one. The encoder says whether the one that did best lately is right, which for an unchanged
  or scrolled row costs a small part of a bit. There are no copies to choose, so there is no search.
- **An item none predicted** is its style, its character and its length. A style is told against the
  one before, a colour against its ground's recent ones or its channels' neighbours, a character by whether it
  stays in its predecessor's 128-character block and then its low seven bits, so any script codes from
  its first few characters without training.
- **Cells that each bring a colour are told as a streak** (`mz/shade.rs`): how many cells it runs, then
  each colour channel as its difference from the best of six guesses made of the cells left, above and
  before, in one adaptive table lookup and a few plain bits (prevents a new colour costing
  some fifty mixed decisions, which took longer than a frame on a screen of them). One is offered
  only where the item before brought a colour told in full, or by the bounds below, and never among the
  cells told flat because they may be an echo.
- **What a frame costs in time is bounded.** Where items keep coming that no predictor knew
  (`STRANGE`, which a hit pays back `GUESSED` of), or after `SPELLED` (2,048) of them in one frame, cells
  are told as streaks whatever they hold. A datagram teaches with at most `LESSONS` (512) of its items and
  `LESSON` (32) cells of each streak; its rows are kept whole, so later frames can point at all of them. Both
  ends count these from what was coded, never from a clock (prevents a noisy screen taking tens of milliseconds
  at each end).
- **Neighbours that are alike are one item**, however the rows were written (`mz/layout.rs`; prevents the
  sender and the browser learning different rows from the same cells).
- **A decision's inputs** are what its contexts counted: in the session, and in what training left.
  A small set of weights, chosen by the question and by how sure the predictors are, mixes them.
  Counts move within a frame, and both ends put them back after it. Weights move only when a
  datagram is learnt from.
- **Links and graphics** are coded a byte at a time after a row's cells.

What training left (`mz/model_data.rs`) is regenerated by `mz_train_model` in the display
simulator. It makes every byte coded before anything was acknowledged a function of the model: the
browser receiver calibration's MZ fixtures (`display-receiver-calibration-fixtures.ts`) and the
terminal worker test's grids (`display-mz-grids.json`) are generated from it, and
`packages/display-fixture` fails when either drifts from the model (prevents a retrained model
failing the browser's calibration).

Both ends teach the model with the same datagrams, in the order they were sent, so nothing of it
crosses the wire (`mz/sync.rs`):

- **Only what the browser acknowledged teaches.** The daemon keeps the rows of every datagram it
  sends, raw or MZ, and takes a step with them once the browser acknowledges it. A frame is coded
  against the last step taken and never waits for one (prevents a frame needing one that was lost).
- **A payload says how far that went.** Its head names the newest datagram considered and the
  ranges before it that were left out, unacknowledged when a later one was. The browser holds
  the rows of what it received until a frame says what became of them, and takes the same steps. What a
  head says of a point is repeated until a datagram that said it is acknowledged.
- **A reordered frame is read.** It names an older state; the browser takes its last steps back from
  a journal, reads it, and takes them again. One older than the journal reaches is dropped like
  a lost datagram and counts as no refusal.
- **What the browser holds is bounded.** The daemon learns from nothing further than `MZ_REACH`
  (128) datagrams past the last point the browser is known to have reached; those datagrams are left out. The browser
  keeps that many and at most `MZ_WAITING_BYTES` (8 MiB) of rows, and a 2 MiB journal. The model is
  1 MiB at each end, whatever the session's length.
- **What was learnt outlives display generations.** Sequences start over at every generation (each
  snapshot: a resize, a resync, a resume repair), so the first frames of one name the point of the
  generation before that they go on from.
- **A snapshot is datagram 0 of the generation it opens.** It is coded per peer against what that peer's
  browser learnt, and teaches as datagram 0 once the browser acknowledges anything of
  the generation, which it does only over the snapshot (prevents the largest frame after a resize or resync
  being coded as if the session had just begun). A snapshot whose peer refused or discarded what it
  was coded against while it was prepared is coded again.
- **What was learnt clears** at both ends only at a session boundary that kept no grid, which the
  resume claim states by carrying no row hashes. The daemon also clears its own when it snapshots an
  authenticated session with no claim to wait for, or whose claim never came: a replacement browser
  holds nothing (prevents a snapshot or frame coded against what the browser discarded).
- **Refusal is loss, and is reported.** A frame whose state the browser cannot reach is refused as
  `display_reference_unresolved`: never acknowledged, its rows re-sent, never a snapshot. The
  browser counts one refusal for each beginning it could not follow, every display ACK carries the count, and a newer
  count makes the daemon begin again from what training left. A lost frame, or one whose outcome never
  arrives, proves nothing about the browser and unlearns nothing (prevents a lossy link
  discarding what was learnt).

A length must not tell what was typed:

- **A frame that may be an echo** holds output applied since an input, until a carrier has taken a flush that
  changed more than the cursor's row and the row above it, that one included
  (`MzPeerState::may_echo`). The inputs are the terminal's, whichever device sent them. A flush held
  for its period while a key comes in holds none of the key's output and answers nothing, and
  neither does one thrown away or refused before a carrier took it. Not covered is what the same key
  draws after that wide flush, as when it was lost, or when other output was applied between the key
  and its echo. A flush that repeats a row not yet confirmed, an echo's spare above all, counts as one
  too (prevents a repeat after a wide flush from being coded by what the session has shown).
- **The choice of form asks nothing of the text.** Such a frame goes raw when it writes one cell, or
  up to three of one row the cursor is not on or just below (`DRAWN_CELLS`), and as MZ whenever it
  writes more, even where raw would be shorter (prevents one character deciding the form, and the form
  the length). Those three are what a program that draws its own cursor echoes: nothing says which
  of them was typed, and a small raw row's length follows from its runs, styles and scripts alone.
- **Its cells near the cursor are coded flat.** Those of the cursor's row up to the cursor (all of the
  row while the cursor is in the last column, where it has not passed the cell it is on) and of the row
  above cost what their kind costs, not what they say: no context is read for them. Two things are
  told short. Cells up to where the cursor had passed when the kept row was sent are told in one
  bit when they are as they were (`PASSED`), but only up to the lowest column the cursor has stood in
  since. Where that is lower, the frame says it in a field of fixed width; the daemon reads it off
  the cursors of the frames it sent (`MzSender::since`), those without rows included (prevents a key
  typed over an erased one, or before another, from showing by its length that it is the same one).
  The blanks that end the row above are a count of fixed width, and none where that row wrapped,
  since the text went through them (prevents a typed space costing less than a letter).
- **Its stream is as long as with any other key.** A stream begins from nothing, so what its last
  decisions hold can leave it a byte shorter. Zeros make it as long as the longest that differs only
  in what even bits hold, three even bits of the payload's head say how many, and the datagram coder
  goes on from the highest state such a stream can leave (`coder::longest`, `push_level`).
- **What was told flat predicts nothing else.** Acknowledged, such a frame's flat cells are kept with a
  mark, one item a cell, so that not even the number of items follows from them. No context counts
  them and nothing looks them up. In a frame that may be an echo no cell is predicted from a marked
  one (`Sight::Hidden`): a row that moved is asked once for each marked stretch, at a fixed price,
  whether it stands as it did in the row the scroll or the rows around it say it was, and if so the
  cells and their mark are carried over (`carry_flat`). Where that finds none, the same is asked of
  the nearest row that held marked cells before the frame, and the row below one that moved is taken
  to come from the row below its own (prevents a line inserted above typed text, with blank rows
  around it, from telling the text). In any other frame they are read like the
  rest (`Sight::Whole`) (prevents the length of what follows a wrapped key, or of another row sent
  with an echo, from telling the key). A run that goes on past the cursor is
  looked up by the part past it, and past the cursor nothing is expected from the part of the kept
  row that the cursor had passed (prevents an erasure's length from depending on what it erased).
- **What still shows.** Typed text that moves in a frame that may be an echo, where neither the
  scroll, the rows around it nor the nearest marked row is where it came from, is told like any other
  text. Of a program that draws its own cursor, an echo wider than three cells, as
  when a whole row goes because the key before is unacknowledged, or one that goes out with another
  changed row, is coded by what the session has shown. Two keys that one state holds, the first
  moving the cursor back and the second typing, leave no cursor in between for the daemon to have
  read. And a line whose first characters are all equal goes whole where another goes as a span.

**A change from a row's leading blanks sends the whole row.** A span whose cells before it are all
blank is widened to the full row, whose added cells cost a fraction of a byte (prevents scrolled
and rewritten lines going out as spans the next frame cannot follow whole).

The partition planner learns entropy prices per row entry, in 1/256-bit units, rather
than learning a packet's compression ratio. Every fitting attempt contributes its row prices,
including an oversized candidate and an output discarded because it did not shrink. Snapshot
attempts contribute the same observations. No separate encode runs to scout a missing key.

A peer keeps row totals by whether the model has learnt anything of the session, raw row size,
content class and first/continuation position. Exact raw length and the captured counts of
cells, visible cells and styled cells refine those populations. A missing exact key reads its
population estimate; an empty position uses the observed sibling position, and a model without
either uses the other's (prevents the first acknowledged row resetting every price and a repaint
being cut for sizes it does not have). Without any
observation the row prior is 0.5. The cost model stores real observations only, and a row's cost
still depends on the entries before it: these are conditional estimates. The exact-key
map grows as new keys are observed. Each exact content/length key holds a fixed four-slot
block for its learnt and first/continuation combinations. Both positions share one
lookup. Integer totals update their cached ratio when an observation arrives; replanning reads
that ratio without repeating the division.

The delta selector sums its rows' predicted costs. It adds the packing-header reservation and a
byte for the payload's head and end. The physical cost functions add Noise framing, channel or reliable-record framing
and the selected FEC group's repair shape. Packet rounding and payload padding are not learned.
The header reservation still bounds predecessor fields that are stamped at admission.

The planner scores a complete utility run using the carrier quote, serialization, sender
preparation service, receiver service and debt, and each FEC or reliable group's recovery tail.
Within a solve, row prices are computed once for each position. The suffix pass prices every
feasible contiguous span before the frontier pass reads it; both passes use the same choices
from a preallocated triangular table covering every span its workspace can receive. Inline
preparation holds one row; the preparation worker holds the maximum legal row count. The
table is overwritten for each carrier/profile invocation, so observations and successor facts
cannot reuse a price from another solve. Arithmetic order and equal-score selection are unchanged.
The planner carries an already emitted open FEC group into suffix replans and compares complete
schedules on both available carriers. When another independent frame is known to wait, the score also
charges the delay its physical data and repair bytes impose on that successor: bytes times
8 divided by the carrier's pacing rate, or its window/RTT rate when window-limited. A relayed
carrier uses its slowest serial bottleneck for this additional delay. This term is separate
from the current run's own predicted delivery latency.

A later captured utility run is already waiting work, even when it shares the presentation.
For an active asynchronous capture, the owner also compares the live row hashes and header
with that capture after the shared hash refresh. A changed state with a grant, a free output
run or causal-input permission is a waiting successor; a banked grant alone is not. The worker
samples this fact for its solve. Snapshots use the same capture identity and signal. Their
chunks assemble one frame, so a following chunk alone is not a successor. With no known
successor the additional byte-delay term is zero; future PTY output is not predicted.

A utility run that fits one datagram raw costs one packet in either form, so the planner's delivery
times cannot tell the forms apart: the run is always attempted, on both carriers, and its smaller
form is sent. Most updates of an agent's terminal are of this shape, a status row or a spinner
repainted several times a second. A larger interactive run is attempted only as a critical datagram
while the edge is the primary display carrier, where compression can keep it out of the reliable
jumbo lane. Stream and bulk delta workloads keep adaptive compression.

## One wrap bit per row

A row prefix carries one wrap bit (`ROW_FLAG_WRAPPED` (`0x8000`), the top bit of `cell_count`),
meaning "this row continues onto the next". The browser's terminal has no VTE parser, so
nothing else can tell it a line wraps, and without it a local resize truncates every
wrapped line rather than rewrapping it. The bit is row-scoped and lives on the row's
*final* cell, the one place alacritty's reflow reads it from, so
`CellRepr::from_alacritty` never sets it and row builders stamp it with `cell_wraps`.
`row_hash` digests it, which is what makes a row that starts wrapping without any cell
changing show up in the diff; it also means a receiver that mis-places the bit diverges
rather than guessing quietly.

## Explicit background coverage

An explicitly painted background remains distinct from the implicit terminal default even
when their RGB values are equal. `CellAttrs::EXPLICIT_DEFAULT_BG` retains that distinction
inside the existing 16-byte cell and 11-byte digest. Other explicit backgrounds are already
distinguishable by their RGB. On the wire, the existing `HAS_BG` bit and color token retain
explicit default-color paint; implicit defaults still omit the color. Both decoders restore
the attribute, so captures, changed ranges, ACK baselines, repair and hashes retain it.

WASM preserves explicit paint as a `Color::Spec` cell. Its receipt, ordering and presentation
follow the same row transaction as text. A cell record paints no background only for an
implicit default; explicit and inverse backgrounds still paint when their RGB matches the
terminal clear color. The image compositor draws these backgrounds between its lowest and
middle image layers.

## Links are ids on cells, URIs on the control lane

An OSC 8 hyperlink reaches the browser as a `u32` link id on each cell it covers
(`CellRepr::link`, 0 for none), never as a URI: an OSC 8 target has no length bound and a
display datagram does. On the wire a row whose entry holds any link sets `ROW_FLAG_LINKS`
(`0x8000`, the top bit of `left`; `ROW_FLAG_GRAPHICS` (`0x4000`) is the other flag bit there, both free because columns are capped at 512) and opens its row
bytes with a span table, `count: u16` then `offset: u16 | len: u16 | link: u32` per maximal
run of one id. A row without links pays nothing and encodes exactly as before. The id is a
cell field rather than a side table so every consumer that compares cells — changed-range
selection, ACK baselines, retained captures — sees a link change as it sees a glyph change.
The field does not grow the cell: shape, style and background provenance share one `CellAttrs` byte,
laid out as the digest's flags byte, and `CellRepr` stays 16 bytes (a `const` assertion
holds it there).

`row_hash` covers links only for a row that has one: its 11-byte-per-cell digest is followed
by one `offset | len | link` record (little-endian) per run, so link-free rows hash as they
always did and a link-only change still diverges. term-wasm keeps the ids beside its grid
(`display_cell_links`) and marks the row's hash dirty on a link-only change, which is not
damage because nothing is drawn.

The daemon's `LinkTable` issues ids during row capture and never reuses one. An id names a
URI, not an OSC 8 region: a program that redraws a link emits a new region (a new
`Hyperlink` allocation, and without an explicit OSC 8 id a new generated id) every time, and
keying on the region re-issued, re-defined and retired every link on every redraw. Capture
looks a region's allocation up first and hashes the URI only for an allocation it has not
seen. Only a target the browser would open gets an id (`openable_url`: printable ASCII
`http(s)`); `file:` links from `ls --hyperlink` and systemd, `man:` and editor schemes stay
plain text and cost no span table, digest suffix, or definition. The table holds one clone of
each region; a region whose only remaining clone is the table's is referenced by no grid
cell, scrollback line, or open template, and a URI left with no referenced region is retired.
The pass runs when the held regions have doubled since the last one, and only at the end of
`update_hashes_for_dirty_rows`, where every changed row has just been captured: mid-capture,
a redrawn row further down already holds a new region of a URI whose old one is gone, and
retiring it there would re-issue it under a new id. Retirement advances the table's
generation. `MSG_TYPE_DISPLAY_LINK_TABLE` (CTRL, reliable) carries
`id → URI` records; a peer is sent the whole live table as a reset when its generation
differs, when a display snapshot is scheduled for it, and after every new Noise session, and
only newer ids otherwise. Definitions span frames bounded by the browser ring's
maximum contiguous entry, the Noise plaintext limit and the protocol-body limit, with RESET
on the first frame only. URL admission refuses a target whose complete definition cannot
fit one such frame; it receives no link id. The browser treats an entry that cannot fit an
empty ring as a protocol violation. An empty reset is still sent, because it is what stops a browser
resolving one daemon's ids against another session's definitions. Order against datagrams
does not matter: the browser resolves an id only when the user points at it, and an id whose
definition has not arrived is simply not clickable yet.

Link activation reads text, wrapping, UTF-16 column mapping, dimensions and OSC 8 ids from
the committed presentation grid. The reply owns its definitions: a reliable table reset
cannot retire the target of a link still displayed during a presentation hold. Definitions
that arrive late can resolve an unknown id within the same authenticated lineage.
