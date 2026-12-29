# Merkur Process Map

This document describes the processes and execution realms Merkur starts, who owns them,
and how they stop. The application server never carries terminal data.

## Local Development

`bun run dev` starts `scripts/dev.ts`, the owner of the local application stack:

```text
scripts/dev.ts
├── merkur-edge                 local blind WebTransport relay
├── merkur-keyd                 the server's keys, behind a Unix socket
├── Bun server --watch           HTTPS/SSE + daemon WSS control
└── Vite
    └── browser execution realms after navigation
        ├── service worker
        ├── transport worker
        ├── terminal/render worker
        ├── event-stream worker
        └── telemetry worker
```

Redis is the separate Docker Compose service started by `bun run infra:up`. The supervisor checks
it before starting with an authenticated PING, including TLS when configured. It builds
the local edge and keyd, starts keyd on `apps/server/data/keyd.sock` with the development keys
`bun run setup` provisioned in `apps/server/data/keyd/`, starts the server, then starts the edge
with a persistent identity and the server's registration secret. The edge publishes its exact URL and
current certificate pins through the authenticated registration endpoint. If any owned child
exits, the supervisor terminates the others. Ctrl-C follows the same path.

The edge starts admission only after initial registration succeeds. A registration-route
404 uses the existing startup retry schedule, and a maintenance-time 404 leaves the process,
endpoint and live splices serving until the next heartbeat retries publication. Authentication
rejection (401/403) and local configuration errors stop the edge.

Use `bun run dev:server` when Vite is not needed. It still starts the edge because a server
without a healthy registered edge cannot issue usable terminal sessions.

The supervisor resolves dotenv once and validates typed Effect configuration. The server,
edge, daemon, and Vite receive separate environments containing their owned inputs;
compiler children receive only platform and compiler inputs. Vite receives the public
OPAQUE pin and an explicit proxy target derived from the server's bind address and port.
It disables dotenv loading and binds strictly to local port 3000. `PUBLIC_ORIGIN` is the
browser-facing origin, including an HTTPS tunnel when configured. `bun run dev:web`
starts Vite alone through the same resolver.

## Application Server

`apps/server/src/index.ts` is the server boundary. Direct execution starts the production
entry point; the E2E launcher calls `startServer` with its verified immutable web-artifact
directory. Each E2E server still owns a fresh local database and Redis process.
The server entry point imports its `elysia-runtime.ts` before route construction. It
registers TypeBox and Exact Mirror through static imports so Bun's standalone executable
carries validation dependencies without an installed `node_modules`.
The workspace catalog pins TypeBox beside Elysia, which takes it as a peer and reads the
`external` field of its compiled build result.

The composition root resolves infrastructure and application dependencies once, then supplies
`SessionServiceLive` from that shared graph. `KeyServiceLive` dials `merkur-keyd` at
`KEYD_SOCKET` and reads its public keys before any service starts; an unreachable keyd, or one
whose OPAQUE key is not the web build's pin, fails startup. One socket carries every key
operation, requests answered in order; a closed socket fails what was in flight and the next
request dials again. Each request has a 10-second deadline, and a missed one gives up the socket
the same way, so a keyd that stops answering cannot hang sign-in. The socket after one the server
gave up on sends a fence first. keyd numbers connections in accept order, and once it answers the
fence, no record write from a connection accepted before it commits. The session service owns
establishment, capability renewal, cancellation and revocation; HTTP handlers translate its
results and errors. Database, Redis and telemetry retain their runtime scopes and finalizer
order.

The composition root snapshots runtime configuration into an Effect ConfigProvider and
supplies the immutable compiled web-public-key pin separately. Text credentials remain
redacted in typed configuration until IO or crypto adapters consume them. Optional box-host
settings are a complete validated group or absent; `WEB_PUSH_CONTACT` is set exactly when keyd
holds a VAPID key.

The Effect runtime owns:

- Elysia HTTP routes and SSE responses.
- Browser presence shares the authenticated device-event connection across screens. First/last
  tab transitions are pushed through Redis pub/sub. One lease per server replica, renewed every
  15 seconds, bounds crash cleanup without browser heartbeat requests or per-client Redis renewals.
- Database OPAQUE accounts, encrypted user-root envelopes, browser delegations, linked daemons,
  refresh families, signed revocations, ordered daemon outboxes, and migrations.
- Redis/Dragonfly presence, active sessions, rate limits, and pub/sub.
- Authenticated daemon WebSocket registrations, bounded outbound queues, ping deadlines and
  batched lease renewal with per-connection regular and failure-retry deadlines,
  session commands, ordered delegation-revocation delivery, and command acknowledgements.
- Replica-addressed Redis subscriptions and scoped socket/timer cleanup.
- A supervised five-second health monitor for the database, Redis command/publisher/subscriber
  connections, daemon-control workers, the liveness ticker, and presence expiry.

Each device-event response runs one scoped fiber owned by the server runtime. Setup Effects
compose directly into that fiber; abort, consumer cancellation, fixed delegation expiry and runtime
shutdown release subscriptions and browser membership. At delegation expiry the stream first emits
`browser-session-ended` and closes. Stream admission follows the response controller's byte
demand, bounded to 64 KiB plus one complete frame, including a large opening snapshot. Native
socket and proxy buffering has its own ownership outside that application queue.
During shutdown, the application's stream owner first closes admission and awaits every stream's
scoped cleanup, then gracefully drains ordinary HTTP requests before disposing the runtime.

Account session changes and device mutations append notification intents in the same SQL
transaction as their state change. The scoped notification worker starts after migrations,
wakes on local commits and scans durable pending rows every second to recover cross-process
commits and lost wakes. It acknowledges only confirmed Redis publication; ambiguous outcomes
can repeat delivery. Browser changes carry exact delegation IDs. Device invalidations advance
the account cursor and request an authoritative snapshot, so replay cannot restore an obsolete
name or resurrect a removed device. Pending intents survive account erasure until acknowledged.

Daemon revocation and unlink intents append replica-addressed wakes to `notification_outbox`
in the same transaction. The existing notification worker publishes each wake on the owner's
control channel and retires unlink intents whose exact owner is gone. Restoring pending rows
recreates those wakes. Each daemon drains independently, so one failed or unacknowledged
delivery cannot hold another daemon. Registration drains that daemon's pending rows before
readiness; a live connection with pending work retries from its existing lease tick. A reset
generation broadcast also wakes pending work so an unlink waiting for the reset marker proceeds
immediately. A wake received during delivery remains pending for the next pass. Idle
control replicas perform no security-table scans. Subscriber reconnection drains connected
daemons once to recover wakes lost during the Redis subscription gap. SQL entries leave pending state only after
daemon acknowledgement or exact unlink retirement. Concurrent delivery of the same revocation
shares its in-flight acknowledgement. Registration records ownership under the unlink
transaction's write lock; relinking cannot make an old unlink retire the new connection.

Failed-login push notices use a separate scoped queue; request completion does not wait for
push delivery. Box-host and push HTTP requests pass Effect's cancellation signal to fetch and
apply their deadline through response consumption. Non-abortable SQL transaction coroutines
settle before interruption can roll back and release their connection.

The Redis service uses Bun's native client with separate command, publisher, and subscriber
connections. Its Effect scope owns reconnect attempts without an attempt limit and closes every
owned client on shutdown. Command and publish operations lease a transport generation through
completion, interruption, or their five-second deadline. A deadline or interruption retires that
generation from new admission and starts its successor. Already-admitted callers retain their own
completion and deadline rights; the last caller to finish closes the retired socket and releases
its pending native commands. Ended leases reject further commands from abandoned callbacks, and
retired generations cannot change successor health. Offline commands are rejected; in-flight
mutations are never replayed.
After a subscriber reconnects, the service restores channel subscriptions without duplicating
local listeners and waits for their acknowledgements before notifying consumers to resync.
Cancelled or failed subscription attempts disable delivery immediately and retire their exact
native listener again when a pending subscribe settles; late completion cannot revive a released
listener or remove its replacement.

Each accepted daemon socket is fenced by `connectionId`, `presenceId`, and `claimSeq`, and only the
current owner may dispatch a command. Command *delivery* fences on the lease alone — `daemonId`,
`userId`, `presenceId`, `claimSeq` — because a reconnect that resumes a suspended lease keeps those
while replacing `connectionId` and possibly `ownerInstanceId`. Acknowledgement matching and broker
retirement still compare the full identity, since there the subject really is one specific socket.

A command still pending when a carrier drops is re-sent to a carrier that resumes the same lease on
the same replica; the daemon recognises a command it already applied and re-acknowledges it from a
short-lived memo instead of executing it twice. Nothing is replayed across replicas — a lease
reclaimed elsewhere leaves the caller to time out and retry. Browser input, display frames, ACKs,
resync, and terminal encryption never pass through this process tree.

## Native Terminal Client

The default `merkur` command and `login`, `logout`, `machines` and `connect` resolve
`merkur-tui` beside the installed CLI, or in the daemon's distribution directory when run
from source. The CLI replaces its process image with that executable through `process.execve`,
passing the arguments, environment and terminal descriptors. The native client owns the PID,
exit status, signals and terminal restoration; no Bun wrapper remains during the session.
Ignored signal dispositions survive exec unless the runtime or native client installs a handler.
A resolution or exec failure reaches the CLI's error boundary and exits with status 1.

`apps/tui` builds `merkur-tui`. Its account workspace owns one UI reactor and a transport
reactor per open tab on separate threads. The UI owns host terminal input, the shared viewer's
presentation grid and ANSI composition; each tab's transport thread owns client session state
and WebTransport. Account requests and the shared machine-event stream run outside host
presentation. Input is modelled on the UI thread before its record and modelled result cross
the command channel. A lazy graphics worker decodes verified tiles and prepares host pixel
rasters; its completion notification wakes the UI directly. Lineage and scene cancellation
fence pending work, and buffer reservations survive until the worker releases them.

Host deliveries own both record and byte credits until the UI applies them, including while
forwarded through the workspace queue. Each tab has 64 delivery slots and a 64 MiB delivery
budget. Carrier ingress reserves bodies before allocating them, with separate 64-slot,
64 MiB control and display budgets and a 64-slot, 4 MiB datagram pulse budget. Bounded reader
owners retain their credits through handoff. Each display or control lane stops admitting
host-bearing events while its prior event waits for host delivery; commands, timers, outgoing
I/O and authenticated input ACK/heartbeat pulses remain selectable. Selective reads leave
blocked display datagrams in QUIC's bounded receive storage, so they do not fence the pulse
reader. UDP retains its ordinary transport loss semantics. Carrier retirement aborts every
owned reader and releases unread deliveries; closing a session refuses queued input before
its terminal status has reached the UI.

Each reliable writer reserves 16 record slots and 32 MiB, keeping both reservations until
its stream write completes. The driver owns one unfinished record per writer and pins its
reliable Noise lane across provider changes until explicit completion or carrier retirement;
enqueueing or dequeueing alone does not release custody. A refused record awaits its own permit.
Datagram input retries, ACKs and writers of other crypto lanes continue independently. The shared
session keeps the unsent reliable input suffix, the latest display ACK and host facts, one
latest plaintext PONG per provider and an exact repair-row bitmap until their writers admit
them. Control-producing commands and reliable control ingress wait for actual writer credit.
Viewport, focus and geometry claims share the input FIFO, applying their host facts before
later input independently of CTRL credit; their outbound frames retain session custody.
A separate 16-slot lifecycle ingress carries closure even when those lanes are blocked.
UI commands own independent input, control and ACK reservations, each with 4,096 slots and a
64 MiB resident budget. Reactor account and dial jobs have an owned cancellation handle and
publish through a 16-result channel; closing a dial or reactor cancels its unfinished jobs.
Dial setup retains unpolled streams until the reactor accepts the carrier and applies
`Connected`; only then do its reader and writer tasks start. Immediate pairing verdicts
and close events cannot overtake dial acceptance, and failed or cancelled setup leaves no
detached tasks.

The host runs in raw mode on the alternate screen. The TUI requests Kitty keyboard flags 31,
bracketed paste and focus reporting. It opens the actual stdin terminal device as a separate file
description, so its nonblocking mode does not change the calling shell's stdin. A host frame
ends with a consumed query (`CSI 5 n`); one unanswered query is allowed. Changed state
composes as soon as the previous frame is consumed, without a refresh-clock wait. Grant-only
refreshes and the viewer's redraw/repair frame bounds retain their 60 Hz maintenance cadence.
Partial host writes retain their offset while the UI continues input, output and ACK processing.
A status row is excluded from remote geometry and pointer input. The viewport states one
cell's pixels when the host reports them, through its window size or a `CSI 16 t` answer, and
only the grid when it reports neither. The first screen holds until the host has answered its
first frame, so that answer is known before any session opens. SIGWINCH updates the
viewport; exit, SIGINT, SIGTERM, SIGHUP and panic restore
termios, host modes and the normal screen.

Host input accepts raw CR as Enter, BS or DEL as Backspace, HT as Tab, and
other C0 bytes except ESC as control-key presses alongside extended keyboard reports. SS3
application-cursor and F1–F4 reports retain their functional identity across split reads. Text
runs stop at each key so text, deletion and submission retain their order across reads.
LF denotes Ctrl-J; bracketed paste retains its text, including embedded control bytes.
The workspace prefix is Ctrl-\\; pressing it twice sends one Ctrl-\\ to the machine.

Press `?` on the machines screen, or `Ctrl-\\` then `?` in a session, to open the
scrollable shortcut guide. Enter or Esc returns to the previous session. The read-only guide
owns local input and hides remote presentation while preserving the session's focus and
viewport ownership. Account dialogs release remote focus while open and restore it when
dismissed. The machine picker keeps availability beside each name, marks the selected row,
and explains how to link a machine when the account is empty. Long local labels clip at
terminal columns with an ellipsis; the editing end of a long sign-in field stays visible.
Passwords and approval codes are masked.

Local screens (sign-in, machines, dialogs) paint into an offscreen terminal grid, and the
host receives the cells that changed, through the composer a remote session uses. A
local frame never clears the host: a multiplexer reads a frame from its pty in pieces and may
redraw between them (tmux does, in a popup), and a cleared screen redrawn halfway is a blank
flash on every keystroke. After a remote session draws, the next local frame repaints every
cell and turns pointer reporting off.

Local chrome uses Quicksilver's tokens: violet headings, `meta` grey for secondary lines,
`faint` frames, an `accentsoft` cursor row, a `sunken` hint bar, and an ok/warn/faint dot
beside each machine's state. Sign-in and the machine picker display the silver-and-violet
Merkur orb, sampled from the web mark's shader into terminal half cells: rendered at 352
pixels, box-filtered in linear light, inside a fixed disc. Wide screens place the orb
beside sign-in; narrower tall screens put a small orb above it. The machine picker puts the
small orb top-left beside its heading, as the web list does, while short screens retain the
compact list. The interactive orb uses 48 compiled shader samples in a four-second loop at
twelve frames per second; its highlights shift and its outline stays still. Animation
patches the orb's rectangle and preserves the editing cursor and pen.
It shares the host's consumption fence with ordinary rendering, coalesces delayed frames, and
pauses while unfocused, hidden, or displaying a remote terminal. Compiled artwork needs no
runtime image decoding or GPU rendering; command help uses the canonical static still.
`NO_COLOR` and `TERM=dumb` use monochrome shading and the host palette.
Regenerate the native and command-help artwork with `bun run scripts/generate-cli-orb.ts`
after changing `packages/quicksilver/assets/orb-still.webp` or
`packages/quicksilver/src/orb.ts`.

`merkur help` groups commands by task. `merkur help <command>`, `<command> --help` and
`<command> -h` show focused usage, examples and options. Help never starts an account or
service operation. `merkur --version` and `merkur -v` print the build version. Commands
without parameters reject extra arguments before changing service state. Command output
uses plain text when redirected, and terminal styling honors `NO_COLOR`. The daemon runtime
keeps structured JSON logging.
The styled command overview includes the orb; focused help and plain output remain compact.

The fish shell integration launches interactive `merkur` client commands inside local tmux
in a borderless popup occupying the attached client's full size at launch. The popup
forwards keys before the outer tmux prefix and root bindings, so Ctrl-B followed by a
command reaches remote tmux directly. Closing Merkur closes the popup, returns its exit
status to fish, and restores the outer client's ordinary keyboard handling. Other clients,
session options and key tables are unchanged. Popup dimensions follow tmux's popup sizing:
shrinking the host clips the popup, and growing beyond its initial dimensions does not
enlarge it. Noninteractive commands and launches outside tmux execute directly.

Without that fish integration, local and remote tmux instances sharing Ctrl-B use the
ordinary nested behavior: Ctrl-B followed by a command controls the local instance, and
Ctrl-B Ctrl-B followed by a command controls the remote instance through tmux's send-prefix
binding. The TUI forwards the received Ctrl-B.

Each tab's reactor reports its retirement, including a panic. A refused driver command retires
only that tab immediately, wipes its queued input and discards speculative presentation;
queued driver output cannot revive it. The authoritative screen remains available. Closed
reactors and completed account jobs are joined; shutdown waits for every committed account operation before removing
revoked credentials. Reopening an ended tab assigns a fresh identity, so its queued output
cannot enter the replacement session. Revocation finishes the reserved host frame, deletes
owned graphics and returns to account entry on the same host consumption fence.

`merkur-tui headless` owns the same client session and viewer without host terminal I/O. It
reads its password from piped stdin, presents at 60 Hz, and prints the presentation grid on
SIGUSR1. Subsequent pipe and terminal input uses an owned nonblocking descriptor; finite
regular files use bounded reads. Pending input does not keep the runtime alive after the
session closes. The transport harness exercises both headless sessions and the interactive
executable in a controlling PTY, with Alacritty interpreting its ANSI output independently.

`merkur-tui agent` is the local session agent: one long-lived process per account directory,
started by the first command that needs it and left running. It takes `agent.start`, then the
`agent.lock` instance lock, resumes the stored account, binds `agent.sock` (0600, in the
directory's 0700 private tree), prints `ready` and only then releases `agent.start`; a command
that finds no agent spawns one under `agent.start` in a session of its own, logging to
`agent.log`, which each start truncates. It holds one tunnel session per machine a command named,
and per online box (below), open until the agent exits, and serves one JSON-line request per connection: a `forward` lasts as
long as its command's connection, listening on 127.0.0.1 and ::1 on one port, with at most one
delegation's flow bound of open connections per machine; an `exec` hands its command's connection
to an exec flow once the command runs, so that connection carries the exec stream, which
`merkur-tui exec` relays to and from its own standard streams. `merkur-tui ssh-proxy <host>`,
the `ProxyCommand` of the `Host *.merkur` block `merkur ssh --setup` writes, which names an
install's `current/merkur-tui` so it outlasts the update that prunes the release it ran from, hands its connection
to an SSH flow the same way and copies its standard streams to and from it. `merkur-tui ssh` is the same
command for git and rsync: it reads the command line they give `ssh`, taking only the options they
pass and refusing any other by name, sends the variables `SendEnv` names as assignments ahead of
the command, runs `-s sftp` as the machine's `sftp-server`, and answers git's `-G` probe as
OpenSSH does. The connection closing altogether,
the command gone, aborts the flow, which kills the machine's command; the command closing only its
end is its input's end. A request names the edge options its
command was given, and an agent started with others refuses it. The agent exits on
`merkur-tui agent stop`, which `logout` sends before signing out, and at the first request after
the store stops naming its delegation or from a command of another release, removing its socket and
releasing its instance lock before it replies, so the command's next connection starts a
replacement; `login` stops a leftover agent too. It runs exactly its server's release
([releases](releases.md), Convergence): no request dials a session, and no box session opens,
before the server's release is found its own, asked once at its first request and again each time
its device stream comes back, as it does after a deploy. On another release it has the install
converge with `merkur update`, tells the waiting command to run again, and exits. Its sessions and
forwarded connections end with it. The agent keeps the environment of the
command that started it.

The agent also follows the account's machines on the device stream, reconnecting on its schedule,
and keeps a tunnel session open to each online box, whose daemon tells it the box user's
listeners (`PORTS`, [transport](transport.md)). It serves each at `localhost:<port>` while the box
listens on it, when 127.0.0.1 and ::1 both have the port free as it appears. It binds without
`SO_REUSEADDR`, so a local server listening on the wildcard address keeps its port; a port the
kernel still refuses for connections in TIME_WAIT, as a box server restarting leaves, it binds with
it, which Linux refuses for a live listener, and on macOS only once a connection to the port is
refused on both loopbacks. Once a box is served it also listens on port 80 of both loopbacks and
routes a request by its `Host`; macOS keeps port 80 on any address but the wildcard for root, so
there it listens on the wildcard addresses scoped to `lo0` (`IP_BOUND_IF`, `IPV6_BOUND_IF`), which
answers only through loopback,
`<port>.<box>.localhost`, the box being its name in lower case with dashes, with the first six
characters of its id added when that is no other box's alone: it reads the request's head, at most
16 KiB, of at most 64 connections at once, the one sending its head longest giving way to a new
one, opens a connect flow to that port and sends the head and the rest of the connection on it,
WebSocket upgrades included, and answers a request for no box port itself, and one a page of
another site sent (`Sec-Fetch-Site`, or `Origin`), unless it is a navigation of the whole page that
only reads; a connection past the box session's flows is answered 503. Every port the agent
listens on, a forward's, a box port's and the router's, admits only the agent's own user, by the
kernel's record of the connecting socket's owner, and a forward's or a box port's connection is
judged by its first bytes before the server is sent any, unless `merkur forward --raw` asked for
none ([security](security.md)). The owner lookup runs on the blocking pool, so each connection's
waits on no other's. A Linux system that keeps
port 80 for root is told the `sysctl` that frees it, and `localhost:<port>` serves on. `merkur
ports` (`Ask::Ports`) shows what is served, and again at each change.

## Local Daemon

`apps/daemon/src/index.ts` is a thin lifecycle owner:

```text
merkur daemon (Bun)
└── merkur-dataplane (Rust)
    ├── user shell in a PTY
    ├── exec commands (one `shell -c` per exec flow, in a process group of its own)
    ├── merkur-dataplane ssh-session (one SSH server per SSH flow, on the flow's bytes)
    └── merkur-image-worker (one isolated inline or descriptor image decode job)
```

The Bun process loads linked config, holds an exclusive kernel lock on a stable instance-lock
file descriptor, starts the dataplane, and
owns the persistent daemon-to-server WSS control connection, ping liveness, reconnect,
and command dispatch. It also supervises terminal-bell reporting and a 30-second structured
health/metric reporter, and serves `merkur profile` on the owner-only socket
`~/.merkur/profile.sock` (see [Native boundary capture](./observability.md#native-boundary-capture));
an unexpected failure in any critical owner terminates the runtime. The
Rust dataplane owns PTY state, server-capability/control-offer validation, user-root daemon-binding
and browser-delegation verification, revocation enforcement, permanent daemon-identity response
signing, one-use ML-KEM/Noise bootstrap, edge/direct WebTransport, input sequencing, display
synchronization, ACK/resync/FEC, and transport heartbeat policy. Each exec flow of a tunnel
session runs its command as a child in a session and process group of its own, on pipes or in a
terminal whose master the flow reads and writes without blocking, at most 64 terminals at once.
A thread per command waits for its exit without reaping it, and reaps it once the flow is closed,
after an aborted flow killed its group, so the group's id stays its own until then.

On a box, `merkur-dataplane port-watch --uid <user>` runs apart from the daemon, under a user of
its own with `CAP_BPF`, `CAP_PERFMON`, `CAP_SYSLOG` and `CAP_DAC_READ_SEARCH` alone
(`packages/merkur-port-watch`), and serves the listening socket systemd made for the box user
alone and passed it, so it touches no path. It builds a BPF program for the
`sock:inet_sock_set_state` tracepoint from that tracepoint's own format file, with no compiler,
libbpf or BTF, attaches it, and only then reads `/proc/net/tcp` and `tcp6`. Every socket is known
by its kernel address, which the program records and the tables print to a reader with
`CAP_SYSLOG`, so a socket both tables and ring report is one socket however the two overlap, and
sockets sharing a port are one listener until the last closes. Changes reach it through a ring
buffer in the order they happened, filtered in the kernel to TCP sockets of tasks of the user; a
record the full ring cannot take is counted, and a moved count makes it read the tables again and
send the difference. Each of at most 16 readers is sent a `+ <address> <port>` line for every
listener open when it connects, then a `+` or `-` line for each change; one that falls a thousand
changes behind is dropped, and its next connection starts from a fresh snapshot. A change is the
uid of the task making it, while the tables name a socket's creator, and a listener in another
network namespace of the same user, a rootless container's, is reported though the box's loopback
does not reach it. The box's daemon is its reader: its dataplane, given the socket's path as
`--ports-socket`, takes each burst of lines as one change of the set, connects again at once when
the watcher ends the connection, as systemd holds the socket while it starts the watcher again, and
stops reading when nothing serves the socket at all.

Inline graphics query, transmit and transmit-and-place commands launch the sibling `merkur-image-worker` with a
clean environment and bounded pipes. The canonical terminal parser holds command order;
the owner retains one unread PTY buffer while helper capacity or validation is pending.
Input admission and ACKs remain live. A partial synchronized-output drain cannot enter
display capture. Reset revokes publication and waits for cancellation before subsequent
terminal semantics; shutdown reaps the helper before dropping terminal ownership. Image
storage and processing have separate reservations, each charged to terminal-local and
shared daemon domains. Only two image helpers can hold processing reservations across
the daemon; cancellation keeps its reservation until the process is reaped. Source
commitments run on blocking workers after output becomes immutable, carrying the same
processing reservation until hashing completes. A cancelled caller cannot expose that
capacity while detached work still owns it. Only published source allocations preallocate
retirement records. Final release only queues the record; one lazy retirement thread wipes
and frees storage, keeping the reservation until physical release. The terminal owner keeps
the completion of every source it removes until it lands. Meanwhile a storage refusal on the
parser path waits instead of answering: an upload's, a placement's, a native reference's and
an animation edit's. The owner sizes an edit exactly from its command, its source and a
frame's decoded patch, and admits all of it before the transaction builds off the owner, so
nothing the transaction allocates can be refused and an edit that fits never waits. A
shortfall there is answered only once every recorded release has landed, so those answers do
not depend on when the retirement thread runs. Two cases stay outside that rule
and remain open: storage that returns with no recorded release, from a static image an edit
superseded while the new frames share its pixels or from what a failed publication or a failed
edit drops, and a native side-channel submission, which reserves on arrival, with no place in
the PTY stream to wait at. A release the parser waits on must never wait on the parser in turn,
so nothing outside the scene keeps a removed source until the parser advances: a transfer ends
when its content retires, and an edit's transaction drops its source when it returns. Encoded
tiles are per-transfer allocations, wiped by their transfer before its credit returns.
The thread uses a fixed 256 KiB stack. Process shutdown joins runtime processing owners
before draining retirement; text-only processes never initialize this worker.
Local builds, native harness artifacts
and signed release archives include the helper; release activation validates all four executables, including `merkur-tui`.
Each PTY also receives a private local descriptor-submission endpoint and credential.
The broker checks OS peer credentials, shares existing image admission, and launches the same
confined helper with the source descriptor as stdin. The helper snapshots the bounded extent
and closes it before decoding. Validated results wait under one-use references; only their
canonical APC consumption can publish them. Reset fences pending submissions; shutdown
stops acceptance, cancels and reaps client jobs, and removes the broker's own socket.
The [native image API](native-images.md) specifies the local contract.

Immutable row projection, finite authenticated asset streams, explicit geometry ownership
and WebGPU rendering are connected. Confined animation composition, shared frame storage
and aggregate packet scheduling use the same bounded owners. Conformance and
integration evidence cover this path; platform and tool validation are outside its scope. The helper
README describes its fixed allocation arena and platform confinement.

Bun and Rust talk over bounded framed IPC whose structs are `snake_case` with
`#[serde(deny_unknown_fields)]` and no `rename_all`. A TypeScript writer emitting a camelCase
key does not produce a slightly wrong payload: serde rejects the whole command and the feature
is silently dead while every TypeScript gate passes, so both sides assert the exact key set
(`packages/shared/src/ipc-wire-conformance.test.ts`, `apps/daemon/src/services/dataplane-client.test.ts`).

Permanent linking starts at the CLI but requires a browser-owned root approval. `merkur link`
uses the five-minute account token from `MERKUR_LINK_TOKEN` (set by the browser's one-line
install-and-link command) to open a ten-minute pending claim, generates the permanent daemon
identity through the one-shot Rust `identity-seal` mode and a separate 256-bit out-of-band code
locally, prints it as an `<origin>/link#<code>` address and QR code, then polls. The CLI handles opaque sealed material; Rust owns key generation and signing. An authenticated
browser recomputes that code's commitment to the exact public claim, asks for the password to run
OPAQUE and unlock the user root, and signs the daemon binding. The daemon verifies the approval
MAC, root signature, and its exact local identity before saving config and completing the claim.
Enrollment issues no daemon bearer credential. The Bun owner proves possession of the linked
identity against a fresh WSS challenge before registration, and signs each HTTP management request.
Those checks never enter the Rust PTY/display path.

For browser-session revocation, the dataplane verifies and applies the signed tombstone, evicts
affected live/dialing/parked peers, and reports acceptance over IPC. The Bun owner synchronously
merges accepted targets into the configuration replayed to a replacement dataplane, then
atomically saves the tombstone set before it acknowledges `delegation_revoke` to the server. Config
saves, rollback and removal share a kernel file lock that is released on process death; each
mutation reads the latest config while holding it. A server outbox item is marked delivered only
after a successful acknowledgement. A rejection is retained as undelivered, keeps the daemon
unavailable for sessions, and is retried after reconnect;
newly linked daemons also receive retained signed revocations with still-live targets before they
become session-ready.

The dataplane's WebTransport maintenance owner serialises four kinds of work on one owned
task at a time — startup, certificate rotation, the STUN reprobe, and the mapping cycle — with a
generation on each so a stale completion cannot publish. The mapping cycle acquires or renews the
v4 gateway lease and the v6 firewall pinhole concurrently, using discovery bound to each
address family; its next run is due at
half the shorter granted lifetime, checked on the heartbeat tick rather than by a timer. Its egress
interface also owns the gateway-announcement socket (`224.0.0.1:5350`, address-reused, joined on
that interface), a detached reader that turns a NAT-PMP address change or PCP `ANNOUNCE` into one
capacity-1 message. The owner validates the announcement against the IPv4 lease and the listener's
exact egress path. A verified reset retires only that allocation without a delayed deletion that
could remove its successor; an in-flight renewal retains cleanup authority until it finishes.
An IPv4 announcement does not invalidate an IPv6 pinhole. The listener is rebound when a cycle
reports a different egress interface and aborted at shutdown with the network-path watcher.

Router grants carry shared cleanup authority across publication, renewal and authenticated
provider adoption. Stale or unpublished results release their authority; a live provider keeps
the grant it actually uses. Conflicting allocations wait for acknowledged retirement, and an
unacknowledged deletion keeps its allocation lane reserved. Shutdown joins grant-creating work,
retires providers and drains deletion before closing the event writer or handing off to an upgrade.

The daemon owns the dataplane; the dataplane owns the shell. Shutdown proceeds in that order.
On orderly shutdown or restart, Bun ends the command stream after accepted FIFO bytes and waits
for the child's actual close. The adopted IPC connection remains readable through Rust cleanup;
writable completion and timer expiry do not complete that fence. Explicit force-stop remains a
separate operation.

`merkur stop` arms the dataplane binary's cold `process-stop` helper before asking the service
manager to stop. Linux uses a pidfd; macOS couples a kernel exit watch to the process audit token.
The helper signals that captured process and waits for its actual exit. The instance-lock
file stays in place; closing the owner descriptor or process death releases the kernel lock.
Its PID is metadata, and child processes do not inherit its descriptor. A daemon executing
from an installed release also holds that release's shared `.owner.lock`; setup and update
prune it only after an exclusive acquisition proves no daemon owns it. Service definitions
preserve the owner's child cleanup: systemd terminates the main process first, and both
systemd and launchd allow the cleanup to finish.

An upgrade keeps that tree and its pids ([Convergence](./releases.md#convergence)). On `upgrade`,
the dataplane binds an owner socket, stops its PTY reader with a `SIGURG` that ends its blocking
`read` and applies every byte it had read, writes the handoff (`handoff.rs`), and `execve`s the
new release's dataplane with the PTY master, the owner listener and the image broker's listener
inherited. The new dataplane rebuilds the screen from the replay, adopts the master and reaps
the shell as its own child, serves the inherited broker socket, and accepts one owner
connection whose peer pid is its parent's. The Bun owner `execve`s the new release's owner after
the acknowledgement; exec closes its lock descriptor, and the replacement acquires the
single-instance kernel lock, writes its PID metadata, connects to
the socket, states the arguments a spawn would pass (`CMD_ADOPT`), and supervises the adopted
dataplane over the socket. A later crash restarts it with a fresh spawn.

## Hosted Processes Outside The Session Path

Two deployed processes are neither started by `scripts/dev.ts` nor part of the terminal data path.
A third, keyd, which `scripts/dev.ts` does start, is off that path too.

`apps/keyd` holds the server's OPAQUE setup, capability signing key and VAPID key
([Server Key Custody](./security.md#server-key-custody)). On the app host systemd runs it as
its own user with no network (`deploy/app/merkur-keyd.service`); the server unit requires it
and joins its group to reach the socket. It answers each connection on its own thread, at most
eight at once, and keeps its attempt log in its state directory.

`apps/stun` owns one blocking Binding receive loop per UDP socket. Ordinary Binding
is stateless and uses fixed buffers. A separate two-thread Tokio runtime owns only
source-consented external WT checks: eight jobs at most, three seconds per job,
a fixed 64-entry replay/rate table, and two admissions per source IP per ten seconds.
No diagnostic connection creates a terminal peer. Authentication and admission
refusals are silent. A host with one public address cannot perform the
independent-address checks; the same binary supports a host with independently
routed addresses. See [`transport.md`](./transport.md).

A box host is an external service that owns the lifecycle of box VMs. The box hosts are rows of
`box_hosts` (id, origin, certificate, `added_at`, `closed_at`), which an operator inserts in the
database as with every other operator decision; the server reads a host's row on every call, so a
host is used from its insert on, with no change to the server's environment and no release. The
id is 1-32 lowercase letters, digits and `-`, recorded on every box and snapshot; the origin is
HTTPS with a lowercase host or IP literal; the certificate is the host's own self-signed TLS
certificate, the only one the server accepts from it (Bun's `fetch` with `tls.ca` replaces the
system roots), so no CA and no DNS name stands between the server and a host. The table's checks
refuse anything else at the insert, and every row naming a host references it, so a host with
anything left on it cannot be deleted. `BoxHostService` authorizes each call with that host's
own bearer token, HMAC-SHA-512 under `BOX_HOST_TOKEN_KEY` over the id, origin and certificate
(`box-host-token` prints it for the host's `BOXD_API_TOKEN`, reading the key from standard
input). The database holds no secret; a row changed to send a host's calls to another address
or certificate derives a token no host accepts; one host's token opens no other; and a host is
re-keyed alone by giving it a new certificate. Without the key, box creation is disabled. Every box host
keeps its own static ML-KEM-1024 link key, expanded from a 64-byte seed it generates and keeps as
a credential; its row holds the key and the box-host authority's certificate of it
(`link_key`, `link_key_signature`, made with `bun run --cwd apps/server box-host-authority
certify`). The web build pins the authority as `VITE_MERKUR_BOX_HOST_AUTHORITY_KEY` (the release
builds pass the repository variable `MERKUR_BOX_HOST_AUTHORITY_KEY`); a build without it creates
no boxes. Before a create, the browser reads `GET /api/boxes/hosts` (every open host, or the
snapshot's host), verifies each certificate, and sends one link request per certified host;
placement asks only hosts it has a request for, and the answer names the host that made the box.

`boxes` records the host of every box, its account and its size, written before that host is
asked to create it and deleted once the host confirms the box gone, so a box is started, saved
and destroyed on the one host that has it, and a box with no row is on no host. The write is
also the pool check: it inserts nothing unless the box fits in what the account's plan holds
(`PLAN_QUARTER_POOLS`: Ultra's one pool plus its extra pools, and nothing on Free or Pro; a Mini
box takes a quarter pool, a Small half, a Large two; an operator account no limit), and the create answers
`box_pools_required`. A new box goes to the open host with the
most unreserved vCPUs, as each reports them at that moment (`GET /capacity`; ties keep the
order hosts were added in), so boxes spread and each keeps room to burst. A host refuses with
`box_capacity` before creating anything, and the next one is asked; when every host refuses, so
does the create. A host that cannot report its room is not asked; when none can, or no host is
open, a create answers `box_host_unavailable`. A host with `closed_at` set takes no new box from
the clean image and keeps serving the boxes and snapshots it has. A box from a snapshot is
created only on the host that keeps the snapshot (`box_snapshots.host_id`), closed or not, so
closing a host strands no snapshot. A
create that fails any other way may have left a box behind, so it is queued in `box_removals`
and keeps its name until its host confirms it gone. The server makes these calls of a host:

| Call | Meaning |
| --- | --- |
| `POST /boxes/linked` | Create a box from a name, its size (`mini`, `small`, `standard` or `large`, the table `BOX_SIZE_SPECS` in `@merkur/shared/api-schema`), `snapshotId` (one of the account's snapshots to start from, or null for the clean image; a snapshot starts only a box of its own size or larger), the server origin, a link token and `linkKeyCiphertext`, the browser's request to this host's certified link key (ML-KEM-1024, unpadded base64url). The answer's `sealedLinkCode` is the code the box's daemon printed, sealed to that ciphertext with `merkur_e2e::BoxHostKey`; only the browser opens it and approves it with the account password. |
| `GET /capacity` | What the host can still guarantee: its threads, memory and disk, each as `total` and `reserved`. Placement reads the threads. |
| `POST /boxes/:id/snapshots` | Save the box as snapshot `snapshotId` if its stored stream fits `allowedBytes`, the room the account has left (the server's to know). The answer is the snapshot's `size` and `bytes`; a larger one answers `snapshot_too_large` with both figures and nothing is kept. |
| `GET /snapshots` | Every snapshot the host keeps, each with `base`: the ZFS GUID of the base image its stored copy is incremental from, or null until the host has copied it off itself whole. |
| `DELETE /snapshots/:id` | Delete a snapshot in its off-host store and, if it is still there, on the host. An exact 404 means it is already gone. |
| `POST /exports/:id` | Start writing a snapshot's disk (`snapshotId`, `base`) as a zstd-compressed raw image for its owner to download, without starting any VM; the answer is the export's state. Starting one that is preparing or ready changes nothing. |
| `GET /exports/:id/state` | An export's state: `preparing`, `ready` with its `bytes`, `failed` with why, or `absent` (never started, or lost to a restart; the server starts it again). |
| `GET /exports/:id` | A ready export's bytes, whole or the one `Range` asked for. |
| `DELETE /exports/:id` | Delete an export. An exact 404 means it is already gone. |
| `DELETE /bases/:guid` | Delete a base image from the host's store once the server counts no snapshot stored against it; `base_in_use` while one on the host is stored, or being stored, against it. |
| `POST /boxes/:id/start` | Start a stopped box. A stopped box keeps its size reserved, so a start is never refused for capacity. |
| `DELETE /boxes/:id` | Destroy a box. An exact 404 means the box is already gone; any other refusal is an error. |
| `POST /connector-jobs` | Start a connector job from its `jobId`, `provider`, `kind`, the app origin and the browser's ML-KEM-1024 `ciphertext` to the host's certified link key. The answer's `hostNonce` (32 bytes) goes to the browser unchanged. A host running as many jobs as it takes answers `connector_capacity`. |
| `POST /connector-jobs/:id/messages` | Hand the job one browser-to-host message, sealed in the browser. |
| `GET /connector-jobs/:id/messages` | Long-poll (`after`, `wait` up to 25 s) the job's sealed host-to-browser messages; `done` once it sent its credential or failure and the host destroyed its container. |
| `DELETE /connector-jobs/:id` | Abort a job and destroy its container. An exact 404 means it is already gone. |

An account's snapshots are rows in `box_snapshots`: name (unique per account), the size of the
box they came from, and `bytes`, the stored stream's length as the host measured it at save,
which the allowance sums (`SNAPSHOTS_PER_QUARTER_POOL` and `SNAPSHOT_BYTES_PER_QUARTER_POOL` per
quarter pool the account holds, included in Ultra or bought; an operator account no limit). Saves are serialized per
account, so two at once cannot both fit the same room, and a save reserves its row before it
asks the host, counted at the whole room offered: a save that fails, is abandoned or outlives the
process turns its reservation into a queued deletion, so the host never keeps a snapshot no
account holds. The stored length, reported once the host has copied a snapshot off itself,
replaces the measured one. Deleting a snapshot drops its row and
queues it in `snapshot_removals` in one transaction; account erasure and retention expiry queue
every snapshot of the account the same way. Each queued box and snapshot names its owner and
why (`box_removals`, `snapshot_removals`: `user_id`, `reason`), and one whose reason is
`lapse`, `reset` or `retention` waits while its owner's open transfer still needs the account's
boxes and snapshots: until each box is saved for it and every snapshot's export is ready
(`sourcesHeldSql`, `data-hold.ts`), read again on every pass. A box already
queued as `lapse` counts as saved. A maintenance loop
(`SNAPSHOT_MAINTENANCE_INTERVAL`, one minute) releases abandoned reservations, carries out the
queue, leaving a snapshot queued until the host confirms it is gone, records `stored_at` and
`base_guid` once the host reports a snapshot copied off itself (with the base in
`snapshot_bases`), and deletes from each host's store a base no snapshot names. A password reset
leaves snapshots alone: a box made from one forgets the identity it carried.

Nothing of a plan's boxes outlives the plan (`billing-lapse.ts`). Boxes run only while the plan is
`active` and they fit its pools: a renewal Paddle is retrying (`past_due`) or boxes beyond the
pools stop them, and they may start again once paid or fitting. An account holding boxes or
snapshots is emailed once per scheduled end (`cancel_at`, `subscriptions.ending_notice_for`) and
once per unpaid period (`payment_notice_for`), each saying what the end deletes. When the server's
record says the plan ended, its boxes stop, and the next pass reads the subscription from Paddle
afresh (`BillingService.confirmEnded`, which stores what it reads): only `canceled` there deletes
anything. Then the boxes' device rows go, and in one transaction the boxes are queued for removal
and every snapshot row is deleted and queued, all as `lapse`, so an open transfer's sources wait
for its exports. An unanswered or refused read deletes nothing and is asked again on the next
pass; billing switched off never confirms an end.

An account can ask to take its data elsewhere (`data-request-service.ts`, the EU Data Act's
switching), only while its plan runs (`no_plan` otherwise). The request holds the account's data and opens a transition of at most 30 days, which
the owner may extend once, while it runs, to any later date, and an operator may set to at most 7
months when 30 days are technically infeasible, never shortening the owner's extension
(`apps/server/scripts/data-request-infeasible.ts`, which emails the owner). A maintenance loop
saves each box as a final snapshot, starts an export of every stored snapshot on its host and
follows each to ready; an export keeps its snapshot's name (`data_exports.name`), so it lists and
downloads after the snapshot is gone. The transition ends at its deadline, when the plan ends if
that is sooner, or when the owner confirms the switch complete, which also ends the plan with its
paid period. A 30-day retrieval period follows once the transition has ended and every export is
ready, counted from the later of the two, so a late or failing export never shortens it; until
then the transfer holds the boxes and snapshots, with no time limit, and once they are ready the
exports alone if the plan has ended. `data_request_overdue` is logged on every pass, and alerts,
while a request older than five days is not ready. Each ready export downloads through `GET /api/data-exports/:id` with a ten-minute HMAC
ticket bound to the account and the export, proxying the host's ranged answer. When the retrieval
period ends, the exports are queued in `export_removals` at once, then the plan ends with its paid
period if it has not already, and the request closes; a plan end Paddle refuses keeps the request
open and is asked again, the exports already gone. A deletion of the account
signed during a transfer sets `erasure_confirmed_at`, which lets the purge go ahead despite the
hold, and the deletion form says so before it asks; signing in within the grace period clears it
with the deletion.

A box's secret profile and the account's connections reach it as one delivery over the daemon
control link (`docs/security.md`, Secret Profiles). After `registered` the daemon sends `secret_key`, its delivery key and the identity
signatures over it, and the challenge it holds, which the server keeps on the `daemons` row
once the signatures verify. The server sends `secrets`, the latest delivery, its revision, the
epoch it was composed at, and the sealing browser's delegation and signature, which the daemon verifies against its own root
before opening it, after each registration and whenever a browser writes a new one
(`pushSecretsChanged`, fanned out over the broker as `secrets_changed`), while the delivery is
sealed under the challenge the daemon holds and the daemon has not refused it. The daemon refuses
an epoch older than the one it holds, opens the rest under that challenge through
`merkur-dataplane identity-seal open-secrets`, records its next challenge and the epoch, writes
the shells' environment and Codex's `~/.codex/auth.json`, and answers `secrets_held` with the
revision it applied (`0` when it applied none), the challenge it holds, and the revision of a
delivery it refused for what it is (`refused`, `0` for none). The server withholds that
delivery and records the delegation that signed it (`secret_delivery_refusals`, cleared when the
challenge moves), so each browser delegation seals a refused delivery again at most once. Which
boxes receive a profile is sealed in the profile, and which boxes are the account's, with the
version of every profile and connection record, in the account's secrets index
(`users.secrets_index_*`, written in the same transaction as every record it names, and only
as the sending browser's delegate signed it), so the server stores ciphertext, revisions, epochs
and challenges and nothing that chooses a recipient. Each change
publishes `secrets-changed` on the browser event stream, which is how a browser learns that a
new box's key arrived, or a box's delivery went stale or was refused, and seals it a delivery. A delivery holds up to 16 KiB of plaintext, so the control link's frames go up to
64 KiB (`MAX_DAEMON_CONTROL_FRAME_BYTES`), with two frames of backpressure on each side.

An account's AI subscription connections (`docs/security.md`, Connections) ride the same
delivery: `GET /api/connections` lists the vault-sealed records with the secrets index, to
every account, and says whether it may make connections (`available`); `POST
/api/connections`, `PUT /api/connections/:id` (compare-and-set on the version) and `DELETE
/api/connections/:id` write a record with the index's next version and the deliveries that carry
it to the boxes, in one transaction; and
`POST /api/connections/:id/lease` takes the two-minute renewal lease. Sign-in and renewal run as
connector jobs on a box host: `POST /api/connections/jobs/reserve` records a job on the first open
host with room (`connector_jobs`; one live job per account, twenty a day unless unlimited), `.../jobs/:jobId/start`
starts it there and answers the host's nonce, `.../messages` relays sealed messages each way (a
poll holds its request up to 25 s), and `DELETE .../jobs/:jobId` aborts it. A job is live until it
ends (cancelled, refused by its host, or done) or ten minutes pass, when its host destroys it. The
billing maintenance loop (`BILLING_MAINTENANCE_INTERVAL`, five minutes) also sends at most two
pushes per renewal cycle for each active connection: one when its renewal comes due, and one when
it expires unrenewed (only the second, if both are owed at once). Each is claimed in the row
(`nudged_at`) and opens Settings, Boxes, at its subscriptions (`/#settings=connections`). The loop also deletes
connector job rows older than a day.

The server destroys a box when its device is unlinked, its account is erased, a password is
reset, or account retention expires. Unlinking calls the host first and drops the row only
once it answers. Requested account erasure rechecks the deadline in its deletion transaction.
Account erasure, password reset and retention expiry record the account's boxes in
`box_removals` in the same transaction that drops the rows that named them, and a maintenance loop (`BOX_REMOVAL_INTERVAL`, one minute) destroys
each queued box and removes its entry when the host confirms. A box the host refuses stays
queued for the next pass. `POST /api/boxes` answers `box_removal_pending` for a name still in
the queue, so a new box cannot take a name whose removal is owed, and `box_name_taken` for a
name any device row in any account still carries, so a row left behind when its box went (an
unlink the host finished and the server did not) never shares its ID with a later box.

Plans are sold through Paddle (`docs/security.md`, Billing). The server calls Paddle's API with
`PADDLE_API_KEY` (sandbox or live, by the key's prefix) to open checkouts, change a subscription's
items and refund, and Paddle posts its notifications to `POST /api/paddle/webhook`; each one makes
the server read the subscription back from the API, so a notification lost for a while only delays
what the Billing tab shows. Once stored, it publishes `billing-changed` on the account's browser
event stream, and a browser showing the plan reads it again, as it does each time its stream
opens; the machine list asks again for its link command and machine count on the same signal. A
checkout opens in a tab of its own on the website's `/pay` page, which reads Paddle.js's
public token from `GET /api/billing/paddle` and, once the checkout is paid, closes that tab
(`#tab` in its address) or loads the app in its place (`#app`, when no tab could be opened).
The website's pricing section and the app's plan list ask `GET /api/billing/offer`, which
sends the visitor's address to Paddle's pricing preview and answers the country and currency
Paddle would bill there, keeping neither; each price then reads in that currency alone, and a
visitor Paddle cannot place sees both. The same answer says how many quarter pools are on sale,
up to Ultra's four.

Box room is sold only while the hosts have it (`box-room.ts`). Each open host's room is its
`/capacity` totals less what the server's own rows put there: every box at its size, and the
larger of its share of snapshot room and the snapshots it keeps, plus snapshots whose box is
gone. A host that does not answer counts as full. Room on sale is that free room, in quarter
pools, less what entitled subscriptions and Ultra checkouts not yet paid hold and have not yet
placed. Checkout and every plan or quarter-pool change that adds room are refused with
`room_sold_out` when it does not fit, checked and recorded under one lock so two buyers cannot
take the same room. Removing room, Pro and extra machines are never refused for room. An unpaid
checkout holds its room for an hour (`CHECKOUT_HOLD_MS`); the billing maintenance loop then
cancels the Paddle transaction and forgets it. The Billing tab, Settings → Boxes and the New
box dialog read the room the account may add (`room` in `GET /api/billing`, which an unlimited
account reads on a server that sells no plans too): a size that does not fit cannot be chosen,
and the waitlist is offered in place of what is sold out. The website marks Ultra, or every
box, sold out and offers the same. The count is by totals, not
per host: a large box may still find no single host with room for it, and creating it is
refused then (`box-placement.ts`). Mini boxes are an add-on on Pro or Ultra, a quarter pool
each; Pro itself includes no box room.

Sold-out room has a waitlist (`room-waitlist.ts`, `room_waitlist`): one place per address,
for Ultra's pool (four quarters) or a Mini box (one). An account joins and leaves from the
Billing tab, or for a Mini box from the New box dialog (`POST`/`DELETE /api/billing/waitlist`),
under its own address, and its place goes with the account. A website visitor posts an address (`POST /api/waitlist`, an urlencoded
form, so a simple CORS request), which is mailed a six-digit code kept only as an HMAC for
ten minutes and five guesses; the code (`POST /api/waitlist/confirm`) places the address.
The website's waitlist dialog also links to an account in its place (a Mini box's first, since
only Pro or Ultra buys one): `/go/waitlist-<room>` opens the app at `/?waitlist=ultra|mini`.
The app drops the parameter before rendering, keeps it in session storage until the account
is signed in (a reload mid-sign-up keeps it), then opens Billing and joins that waitlist
(`apps/web/src/app/arrival-url.ts`). Each billing maintenance pass removes Ultra places whose
account holds an entitled Ultra subscription and places whose hold has ended, then walks the
waiting places in join order and mails each whose room fits what is on sale. A place mailed
holds its room for a day (`held_until`, `WAITLIST_HOLD_MS`): `promisedQuartersSql` counts it as
promised to every account but the one with the place's address, until that account opens an
Ultra checkout or holds Ultra, which count the pool themselves, or buys the Mini box, which
deletes its place. The email names the hold's end and links to `/?billing`, which opens
Billing once signed in, and Billing shows the hold (`heldUntil` in `GET /api/billing`). A
place whose mail fails keeps waiting. Without Paddle, email delivery and the website's
origin, the server keeps no waitlist (`waitlist` null in `GET /api/billing`).
A new account starts a seven-day trial with three machines and no box room, and needs no card;
once it ends without a plan, the account opens no session and links no machine (`docs/security.md`,
Billing, Access). The billing maintenance loop revokes the sessions of each account that lost
access. Without the Paddle variables the server sells no plans: the trial never ends, and only an
operator account creates boxes.

Starting or unlinking a box requires its box ID to identify exactly one linked daemon globally;
sharing that ID within or across accounts makes it unsafe for either account to act on.

The host owns every policy decision (image, lifetime, quotas, capacity), so none of it is on
the wire. A box is a hosted variant of the ordinary local daemon: the container runs its own
Merkur daemon and appears as its own device, so a box host adds no transport, no auth path,
and no data plane, and never carries terminal traffic.

A box host relies on four things from this repository, and nothing else: the `merkur link`
output (`apps/daemon/src/cli/cli-output.test.ts` pins it); the daemon's published WebTransport
endpoint setting and `MERKUR_WEBTRANSPORT_PORT` (`packages/config/src/daemon-config.ts`); the
shell-integration snippet it installs in each box, without which the daemon sees no
authenticated `OSC 133;B` and grants no speculative local echo; and the signed release assets
with `merkur setup`. A box's daemon converges to its server's release like any other
([Convergence](./releases.md#convergence)).

## Browser Realms

The Solid application remains on the main thread. Heavy terminal work is split into workers:

| Realm | Responsibility |
| --- | --- |
| Main thread | UI state, credentials and HTTP bridging, device selection, input event capture, DOM hints, and explicit worker-failure supervision. |
| Transport worker | Owns one Rust `Session` through the E2E WASM wrapper: authentication, Noise, path ranking, input/retry, heartbeat and recovery; browser adapters own native carrier I/O and HTTP bridging. |
| Terminal worker | Owns one Rust `ClientViewer` through term WASM: display receipt/apply, retention, FEC, ACK and presentation readiness; WebGPU rendering and host effects stay worker-owned. |
| Graphics workers | One to four, started by the terminal worker when visible images need them. Each decodes tiles that the Rust `Session` has verified and returns premultiplied pixels; none keeps a tile. |
| Service worker | PWA shell caching, update lifecycle, and push notifications. |
| Event-stream worker | Fetches and reads the authenticated SSE streams (`GET /api/devices/events`) and posts their parsed events to the main thread. It does nothing else, so it is never busy when a chunk arrives: iOS WebKit holds back body chunks that queue behind one another on a busy reading thread until more data arrives. |
| Telemetry worker | Drains the three SharedArrayBuffer perf rings, decodes them, and POSTs NDJSON — a full batch as soon as it exists, the tail on a slow timer. Exists so profiling costs the main thread nothing; it is spawned only while the account has performance reporting on. |

The transport worker preserves its terminal-owner identity across recovery attempts. Page hints
wake backoff or start a non-displacing candidate; they never stop/start the worker's session.
Only explicit worker failure replaces the worker, with callbacks fenced to their original start.
Recovery progress crosses to main for diagnostics; it cannot drive retry decisions. Main writes
one outcome per attempt to its perf ring, including the last observed phase if the worker crashes.

A terminal-worker pump failure retires both consumers, revokes prediction readiness, cancels
presentation work and reports one fatal event before closing the worker. Idle-wait callbacks
belong to their pump generation; a retired generation cannot resume or fail its successor.

On a shell-cache miss, a successful network response is delivered even if caching it fails.
A service-worker update installs only after its complete generated shell manifest is cached.
It then waits while the current worker serves the running pages and their hashed worker scripts.
Returning to a visible page asks the registration for an update, since an installed app that
never navigates is otherwise never checked. The banner follows `registration.waiting` exactly and
sits in the top notice rail, clear of the home indicator and keyboards. Its Reload action activates
the waiting worker, or whichever newer build replaces it; activation claims clients before any
cache work. Every already-controlled page, and the page that asked even if it was uncontrolled,
reloads on controller replacement. Activation then retires older shell caches unless another build
is installing or waiting, whose own activation retires them. First installation claims the page
without reloading. Replacing the cache while leaving existing pages running strands their old
worker URLs after a deployment, leaving terminal startup reconnecting.

Terminal notifications carry the originating machine's fragment destination. A notification click
enqueues that destination to an existing app window before focusing it, preserving its document,
or opens the fragment destination in a new window. The app installs its controlling-worker message
listener before enabling the browser's queued messages, retains the destination through
authentication, and resolves it against the account's live machine list before connecting. An
offline or unlinked destination shows an error and suppresses reconnection to the last-opened
machine. A request for a different machine retires the current terminal before waiting for a live
list; a request for the current machine keeps its session.

Device selection starts transport in the same turn that mounts the terminal. The next animation
frame controls presentation of the terminal view, without gating either worker's startup.
The transport worker starts session-auth preparation as it starts; preparation overlaps the
delegation vault read with crypto runtime initialization, and the edge is dialed once issuance
names it. Runtime readiness gates
key generation, and delegation readiness gates the session proof. Canceled attempts cannot present
an old terminal view or retain a late delegation result.

The account screen exposes one Continue action. The browser owns separate OPAQUE login and
registration client states, starts both through one server request, and chooses a finish endpoint
only from the local OPAQUE login result. Both branches share one server flow, which the first finish
attempt consumes. Registration policy remains server-owned; disabling account creation does not
add a different browser mode or start response.

Authentication storage is origin/profile scoped and uses the same path in a normal browser tab and
an installed PWA. One active ML-DSA-87 delegate seed is AES-GCM encrypted in IndexedDB under a
nonextractable IndexedDB `CryptoKey`; its root-signed certificate expires after exactly 30
non-sliding days. A surviving refresh cookie plus that vault lets reloads, browser restarts, and
phone restarts resume without the password. Different browsers/profiles are separate trusted
sessions. PWA installation adds no hardware binding or stronger trust boundary, and same-origin
JavaScript can still invoke the stored key.

## End-To-End Tests

`bun run test:e2e` uses Playwright's web-server lifecycle to start
`tests/e2e/start-server.ts`. That process owns a non-persistent Redis instance, a fixed test-only
OPAQUE setup and matching browser public-key pin, generated access-token HMAC and edge-registration
key material, a test-only ML-DSA-87 session seed, an isolated SQLite database, a production web
build, and the Bun server. Local `.env` files are disabled. Teardown removes the database, Redis
directory, and all children.

`bun run test:e2e:transport` adds the real transport tree:

```text
run-edge-harness.ts
├── merkur-edge
└── Playwright
    ├── isolated Redis + server
    ├── Chromium
    └── linked Bun daemon
        └── Rust dataplane
            └── test shell
```

The transport suite is explicit because it requires Rust artifacts, Chromium WebTransport, and
the local blind edge. Failure artifacts live under `test-results/`.

With no spec filter, `run-edge-harness.ts` runs Playwright twice against the one edge it started:
first serially, one worker, over the three specs that assert a hard p95 millisecond budget and
cannot tolerate concurrent load, then fully parallel over the specs whose daemon/account/browser
context is isolated per worker (multiple copies of the tree above running concurrently against the
shared edge and server). The latency phase goes first because what runs *before* a timing
measurement is part of it: a host that has just torn down the parallel phase is not a quiet one,
and no settle delay reliably makes it one. Both phases run even when one fails. One browser
harness runs per host: `scripts/host-harness-lock.ts` holds a kernel `flock`
from before the native build, and a second harness waits for the first instead of loading the
machine under its latency phase.

### Suites

No single command runs every spec. Each spec belongs to exactly one config:

<!-- generated:e2e-specs -->
| Command | Config | Profile | Specs | Phase |
| --- | --- | --- | --- | --- |
| `test:e2e` | `playwright.config.mjs` | default | `app`, `auth-cross-tab`, `auth-resilience`, `display-burst-paint`, `keyboard-navigation`, `telemetry-consent` | one Playwright run |
| `test:e2e:email` | `playwright.email.config.mjs` | default | `auth-email` | one Playwright run |
| `test:e2e:burst` | `playwright.burst.config.mjs` | default | `display-burst-paint`, `fence-poll-cadence` | one Playwright run |
| `test:e2e:site` | `playwright.site.config.mjs` | default | `site`, `site-blog` | one Playwright run |
| `test:e2e:transport` | `playwright.edge.config.mjs` | default | `carrier-rebind`, `client-idle-work`, `device-list-updates`, `edge-handshake-reorder`, `edge-sweep`, `ios-webkit-startup`, `startup-latency`, `terminal`, `terminal-cursor-motion`, `terminal-geometry-matrix`, `terminal-graphics`, `terminal-input-matrix`, `terminal-links`, `terminal-performance-matrix`, `terminal-selection`, `terminal-touch`, `terminal-touch-matrix`, `transport-latency`, `tui-headless`, `tunnel` | serial `--workers=1`: `startup-latency`, `terminal-performance-matrix`, `transport-latency`; then 17 functional specs in parallel |
| `test:e2e:tui` | `playwright.edge.config.mjs` | default | `tui-headless`, `tui-rebind`, `tunnel` | one Playwright run, `--workers=1` |
| `test:e2e:latency` | `playwright.edge.config.mjs` | default | `transport-latency` | one Playwright run, `--workers=1` |
| `test:e2e:latency:impaired` | `playwright.edge.config.mjs` | `typical`, 3% loss, moderate reorder | `transport-latency` | one Playwright run, `--workers=1` |
| `test:e2e:transport:impaired` | `playwright.edge.config.mjs` | `typical`, 3% loss, moderate reorder | `terminal`, `terminal-geometry-matrix`, `terminal-input-matrix`, `terminal-performance-matrix`, `terminal-touch`, `terminal-touch-matrix`, `transport-latency` | one Playwright run |
| `test:e2e:transport:impaired:functional` | `playwright.edge.config.mjs` | `typical`, 3% loss, moderate reorder | `terminal`, `terminal-geometry-matrix`, `terminal-input-matrix`, `terminal-touch`, `terminal-touch-matrix` | one Playwright run, `--workers=1` |
| `test:e2e:plaintext` | `playwright.edge.config.mjs` | `fast` | `wire-plaintext` | one Playwright run, `--workers=1` |
| `test:e2e:rebind` | `playwright.edge.config.mjs` | `fast` | `carrier-rebind`, `tui-rebind` | one Playwright run, `--workers=1` |
| `test:e2e:handover` | `playwright.edge.config.mjs` | `FORCE_EDGE=0`, `fast` | `network-handover`, `tui-direct` | one Playwright run, `--workers=1` |
| `test:e2e:transport:reorder` | `playwright.edge.config.mjs` | `typical`, `handshake-split` scenario | `edge-handshake-reorder` | one Playwright run, `--workers=1` |
| `test:e2e:edge-topology` | `playwright.edge-topology.config.mjs` | default | `edge-topology` | one Playwright run |
| `test:e2e:cloud` | `playwright.edge-cloud.config.mjs` | default | `edge-sweep` | one Playwright run |
| `test:e2e:edge-probe` | `playwright.edge-probe.config.mjs` | default | `edge-wt-probe` | one Playwright run |

- Reachable only by an explicit filter (pass the spec name to the harness): `display-resync-recovery` (`playwright.edge.config.mjs`; driven by `scripts/run-terminal-network-matrix.ts`); `relay-keystroke-packets` (`playwright.edge.config.mjs`; driven by `scripts/run-relay-keystroke-packets.ts`); `terminal-direct-latency` (`playwright.edge.config.mjs`; no script drives it); `terminal-redraw-reference` (`playwright.edge.config.mjs`; driven by `scripts/run-terminal-redraw-reference.ts`).
- Dedicated harness configs: `tui-nat` (`scripts/natlab/playwright.native.config.mjs`; driven by `scripts/natlab/run-native.ts`).
- In no config, so no `test:e2e*` script can select them: `terminal-direct-reference` (driven by `scripts/run-terminal-direct-reference.ts`); `terminal-packing-delivery` (driven by `scripts/run-terminal-packing-delivery.ts`).
<!-- /generated:e2e-specs -->

The table is generated by `bun run generate:docs` from the Playwright configs, the `test:e2e*`
scripts, and `scripts/run-edge-harness.ts`; `check:docs` fails when it is stale. What each run
needs, and what it proves, is hand-written:

- `test:natlab`: privileged isolated Linux namespaces control both NATs and firewalls. The
  discovery and mapping mechanisms run beside a dedicated native-session suite in
  `scripts/natlab/playwright.native.config.mjs`, driven by `scripts/natlab/run-native.ts`.
  That suite connects the actual headless TUI and daemon through the fixture's account,
  capability, Noise and direct-upgrade flow, and runs a browser relay baseline inside the same
  constrained client namespace. Its native programs and pinned runtimes are staged
  into a disposable source snapshot, so cross-platform builds do not replace installed host
  artifacts. It is outside the ordinary browser transport suite.
- `test:e2e`: builds the Rust dataplane for link claims; isolated server/account state; macOS builds require Xcode Command Line Tools.
- Every `playwright.edge*.config.mjs` run (`test:e2e:transport` and the rows sharing its config): Rust artifacts; the harness starts the local edge; the iOS spec runs only when its SafariDriver prerequisites are available. The network-fault cases in `carrier-rebind`, and `edge-handshake-reorder`, **skip** without an explicit calibrated profile; `test:e2e:rebind` and `test:e2e:transport:reorder` supply it. The carrier-rebind ownership, renewal, and lost-final-flight regressions also run under the default profile. With no spec filter, `run-edge-harness.ts` runs the three specs that assert hard p95 millisecond budgets serially first, because a real GPU fence is skewed by concurrent load, then the functional specs in parallel (`E2E_TRANSPORT_WORKERS`, default one worker per three cores; each worker fixtures its own isolated daemon and account). An explicit spec or filter opts out of the split and runs as one plain Playwright invocation.
- `test:e2e:rebind`: the calibrated 50 ms fast profile. The suite proves the session survives and keeps its terminal, recovery takes the rebind path with no server round trip within its authorization epoch, and generation-budget exhaustion renews that epoch without replacing the session. Candidate proof leaves the incumbent attached; input acknowledged there while the final flight is held retains its sequence namespace after handover. Lost final flights and commit acknowledgements reconcile before another key cut. Online/visibility events cannot cancel a connected session, including after full re-issuance.
- `SESSION_TOKEN_TTL_MS=2000 bun run test:e2e:transport --workers=1 --grep 'an expired authorization'`: holds proactive renewal until a real server-signed capability expires, then proves the daemon's authenticated refusal triggers renewal and a committed rebind on the same session. This case skips without the explicit short lifetime; the harness forwards the existing server setting.
- `test:e2e:transport:reorder`: the calibrated 120 ms profile with the explicit `handshake-split` fault. Runs 40 fresh cold WebTransport dials through a real Chromium client; fails if the edge times a session handshake out, or if a dial exceeds 8 s from `transport_start` to `transport_connected`. It guards the handshake against a lost or reordered SETTINGS frame: whole-datagram loss or reordering cannot split the edge's coalesced server flight, so the named scenario delays its crypto prefix by one base hop while releasing the suffix.
- `test:e2e:burst`: the standalone browser burst harness.
- `test:e2e:cloud`: a configured remote server and edge. `test:e2e:edge-topology`: Rust artifacts; the harness starts every edge. `test:e2e:edge-probe`: `EDGE_URL` and `EDGE_CERT_HASH` for a running edge.
- `bench:terminal-network-matrix` (not a `test:e2e*` script): terminal, cursor, geometry, input, performance, edge-sweep, transport-latency, carrier-rebind, and forced real-protocol resync suites in a resumable 80-cell Chromium plan: the 28 workload and 12 recovery profiles each run under two deterministic seeds across calibrated 50/120/200 ms application RTT, requested loss/reordering combinations, short burst loss, and temporary congestion; writes an atomic checkpoint to `test-results/terminal-network-matrix.json` and per-cell raw browser/proxy artifacts plus a synchronous final daemon/Rust transport sample beside it.

The `playwright.edge*.config.mjs` files are not runnable directly. Their harness scripts build the
Rust artifacts, start the edge, and export its coordinates before invoking Playwright; each config
says so in its header.

For browser-specific transport checks, set `PW_E2E_BROWSER=chromium` (the default) or
`PW_E2E_BROWSER=firefox`; the latter launches Playwright's bundled Firefox without Chromium
launch flags. Artifacts identify the actual browser build and GPU. A bundled Chromium run is
not evidence of a separately installed Chrome version.

Two additional serial benchmarks use `playwright.edge.config.mjs` through explicit harness
filters, not the default functional run. `scripts/run-terminal-redraw-reference.ts` runs
`terminal-redraw-reference` with 100 staged redraws per selected RTT, retaining common-event
raw traces for revision comparisons. The direct-carrier regression is:

```sh
FORCE_EDGE=0 EDGE_NETWORK_PROFILE=typical DIRECT_NETWORK_PROFILE=fast \
  bun run scripts/run-edge-harness.ts terminal-direct-latency.e2e.ts --workers=1
```

It delays the direct carrier itself to 50 ms, keeps the production companion edge slower,
and measures printable input, Backspace, small redraws, and large redraws separately. Merely
disabling `FORCE_EDGE` would bypass the edge emulator and is not a network benchmark.

The network emulator has one current contract. Set `EDGE_NETWORK_PROFILE` to `fast`, `typical`, or
`difficult`; optionally select `EDGE_NETWORK_DATAGRAM_LOSS_PERCENT` (`0`, `1`, `3`, or `9`),
`EDGE_NETWORK_REORDER` (`none`, `light`, or `moderate`), `EDGE_NETWORK_SCENARIO` (`steady`,
`burst-loss`, `congestion`, or `handshake-split`), and an unsigned `EDGE_NETWORK_SEED`. The removed
delay/denominator/phase knobs are rejected rather than silently approximated. Base delay and
centred jitter apply on all four proxy legs in an application round trip. Exact loss, reorder,
burst loss, and congestion apply only at edge-to-client egress, so each browser↔daemon logical
direction crosses one destructive fault site and a requested 9% is not compounded into 17.19%.

Every proxy relay (one UDP source, so one QUIC connection) owns its trace: per-direction packet
ordinals and a seed mixed from its admission order and the current trace key. Its loss, jitter, and
reorder decisions never depend on another connection's volume, and each complete 100-packet window
of its downstream holds exactly the requested losses. The control verb `mark:<nonce>:<key>`
restarts every relay's ordinals under that key at its next packet, so two windows marked with one
key replay the same decisions relay by relay; `reset` does the same under key 0 and also clears the
epoch's counters, so a spec that resets before each window replays from ordinal zero. `settle`,
`mark`, and `stats` report each live relay's pending packets, its exact ledger since the mark, and
the most packets each of its delay lines held at once since the mark; `settle` and `mark` also
report every relay's ledger since the mark together, which keeps the packets of a relay that has
detached since. Congestion windows share one downstream bottleneck queue. The delay lines never
drop for capacity: a relay's 65,535-packet lease is the only bound, and a packet an exhausted lease
refuses is a harness drop that fails the run.

The touch terminal stays edge-to-edge, without safe-area padding. Its app shell owns
viewport positioning; the body is scroll-locked but not fixed. Rotation, resize, and
scroll notifications resynchronize its height and reset a retained document scroll origin.
`terminal-touch` covers portrait/landscape/portrait sizing, delayed scroll offsets, and
touch activation of keyboard and Back. This emulation does not replace testing rotation
in an installed iPhone PWA with a connected terminal.

`bun run test:tpm-sim` starts an isolated Docker `swtpm`, exercises the raw TPM command path and
signing worker, and removes the container. To run browser transport tests against an already
running simulator, set `MERKUR_TPM_SIM_ADDR=127.0.0.1:<port>` on `test:e2e:transport`; the harness
syncs the dataplane built with `--//packages/merkur-identity-seal:tpm_sim`, Cargo's `tpm-sim`
feature. Ordinary release builds omit that feature.

## Build And Release

| Command | Process boundary |
| --- | --- |
| `bun run build:web` | Resolve the local public pin, build the WASM packages, run Vite with public inputs only, then install the voice models beside the result. |
| `bun run build:server` | Compile the Bun server executable. |
| `bun run build:daemon` | Build this platform's release archive through Bazel: the CLI, the profile-guided dataplane, the image worker and the terminal client. |
| `bun run build:native` | Build, in the release profile, and install the dataplane, isolated image worker and terminal client into apps/daemon/dist, the edge and the harnesses' network peers into apps/edge/dist, keyd into apps/keyd/dist, and the terminal client's live driver into apps/tui/dist. |
| `bun run build:wasm` | Build the terminal, browser E2E and image tile decoder WASM packages through Bazel and copy them into the source tree. |

The tag-triggered CI release workflow builds daemon tarballs for macOS arm64, macOS x64,
Linux x64, and Linux arm64, smoke-tests each compiled CLI and dataplane, signs in the
protected signing job, and publishes the four artifacts with one canonical
ML-DSA-87-signed release manifest to GitHub Releases; see [CI operations](ci.md).

### Health and lifecycle states

Server liveness is independent of dependencies. Readiness starts with every component in
`starting`, becomes `ready` only when every component is `healthy`, and returns to `not_ready`
when any component is `unhealthy`. The server marks every component unhealthy before draining the
HTTP listener during orderly shutdown.

The daemon is ready only while its control state is `registered` and its dataplane state is
`ready`. Control moves through `starting`, `connecting`, `registering`, `registered`, `backoff`,
`superseded`, or `updating` (the server runs another release and the daemon is converging); dataplane health is `starting`, `ready`, `down`, or `fatal`. A superseded daemon
closes its dataplane scope and remains dormant so launchd/systemd cannot restart it into a
replacement loop; process signals can still stop it normally.

Linked daemon configuration has one exact, unversioned active shape with pinned
`daemon_identity_seal: {backend, material}`, user-root public key/epoch, root-signed daemon
binding, and sorted browser-delegation tombstones; startup rejects any other shape. The link
command alone also reads the older `daemon_identity_signing_seed` layout, once, to re-link a
daemon that still carries it (`apps/daemon/src/cli/legacy-daemon-config-migration.ts`). Kysely runs a whole migration pass and its
bookkeeping in one transaction, so a pass that fails anywhere leaves the database exactly as it
found it, ledger rows included. Server configuration validates the stable setup, runtime public key, and web-build
pin before that transaction begins.
Full health documents, metric names, log behavior, and OTLP ownership are in
[`docs/observability.md`](./observability.md).

## Profiling And Device Acceptance

The project-wide harness records repeated hot-path metrics plus wall time, CPU time, maximum RSS,
variance, and baseline regressions. Use `bun run bench:all` for the fast benchmark set,
`bun run profile:services` for every service, and `bun run profile:full` for the complete release
profile. The methodology and profiler/soak options are documented in
[`docs/performance.md`](./performance.md). Where the dataplane's time goes is a native trace:
`merkur profile record` captures a live session, `bun run profile:sim` the simulated display
pipeline, and `bun run profile:query` answers from either in SQL
([Native span profiling](./performance.md#native-span-profiling)).

Repeatable benchmark sources live under `scripts/`. A root script without a package command or a
reachable command dependency fails `bun run check:files`.

`spikes/webtransport-ios` is an isolated real-device prototype for the iPhone WebTransport drain
gate, run as two processes with `bun run spike:ios:server` and `bun run spike:ios:web`. Its
final-tail loss calculation excludes an entirely missing trailing burst, a known limitation of the
spike. Its UDP extra-hop scenario is not Merkur's application-level edge splice.

### Direct-discovery lifetime

The Rust PTY owner owns a bounded traversal queue and one outstanding blocking-pool batch.
Offer handlers enqueue work without sending punch packets inline. Batches include port generation,
side-channel locks and socket sends; timer pacing and cancellation stay with the owner. Shutdown
joins the outstanding batch, and topology invalidation aborts queued work. A running batch is at
most 16 packets. IPv4 mapping and IPv6 pinhole acquisition run concurrently in the maintenance
owner's task, outside terminal traffic. Browser direct races run in the transport worker, own
all connection/timer lifetimes, and leave the edge relay available during discovery.

The native driver owns its discovery, dial and router-maintenance task joins. Graceful exit
revokes checks, closes and drains producer channels, retires carriers and joins cancelled
producers before draining router workers. A router worker retains its UDP socket through lease
or pinhole deletion, and the driver waits for that cleanup before returning to its runtime.
Failed renewal retires the binding from cold discovery while an admitted carrier retains its
socket and grant. A failed deletion retains both until the driver's scope ends. Each physical
socket counts against the binding budget until its last carrier, Quinn I/O poller or cleanup
owner releases it. New allocation waits for actual resource release when that budget is full.

Hardware identity opening occurs before control authentication. A bounded Rust signing worker owns
both proof halves; HTTP/WSS callers request proofs through IPC `0x10` and receive `0x94` before the
command acknowledgement. Session signing parks a pending auth attempt and resumes it through an
owner-loop completion without blocking PTY/display processing. Backend failure exits 3 and requires
relinking; there is no automatic software downgrade. The runtime requires the composite identity,
and a link made under any earlier shape is invalid. See [identity custody](security.md#hardware-bound-daemon-identity).
