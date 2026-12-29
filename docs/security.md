# Merkur Security Model

Merkur protects the contents of a terminal between an authorized client and a daemon
linked to the account. This document is the threat model: who is trusted with what, how each
credential is made and revoked, and what the design deliberately does not cover. The trust split
is this. The application server runs the account, the device list, presence, and short-lived
session issuance. It never holds a password, a user-root seed, a client delegate seed, a daemon
identity seed, or a terminal key, so a compromised server database or session signer cannot forge
a user signature, impersonate a daemon, or decrypt a terminal. Its own keys, the OPAQUE setup and
the capability signer, live in a separate key service it can ask but not read. The edge (Merkur's blind relay)
splices ciphertext it cannot read. Only the browser profile or native terminal client and the daemon
see terminal plaintext.

The account owns an ML-DSA-87 user root generated in the browser. Password authentication uses
OPAQUE, and the OPAQUE export key unlocks an encrypted copy of that root only long enough to create
a browser delegation or approve a permanent daemon link. Normal browser use relies on a
fixed, 30-day ML-DSA-87 delegation stored in that browser profile; it does not ask for the password
again after a reload or phone restart. Each terminal connection runs a fresh, one-use ML-KEM-1024
bootstrap, and terminal traffic is ChaCha20-Poly1305 through Noise. Post-quantum work happens at
setup, never in the per-frame input, display, ACK, FEC, or render path. This is a scoped
terminal-session construction, not a claim that the whole web product is quantum proof.

Contents:

- [Trust Boundaries](#trust-boundaries)
- [Accounts: OPAQUE And The User Root](#accounts-opaque-and-the-user-root)
- [Server Key Custody](#server-key-custody)
- [Browser Delegations](#browser-delegations)
- [Logout, Revocation, And Presence](#logout-revocation-and-presence)
- [Linking A Daemon](#linking-a-daemon)
- [Hardware-Bound Daemon Identity](#hardware-bound-daemon-identity)
- [Native Client Credentials](#native-client-credentials)
- [Daemon Management Proofs](#daemon-management-proofs)
- [Session Establishment](#session-establishment)
- [Carrier Rebind](#carrier-rebind)
- [Post-Quantum Claim And Limits](#post-quantum-claim-and-limits)
- [Rate Limiting And Trusted Proxies](#rate-limiting-and-trusted-proxies)
- [Sensitive Local State And Hard Cutover](#sensitive-local-state-and-hard-cutover)
- [Speculative Echo And The Prompt Boundary](#speculative-echo-and-the-prompt-boundary)
- [Links And Opening URLs](#links-and-opening-urls)
- [Terminal Effects](#terminal-effects)
- [Metadata And Telemetry](#metadata-and-telemetry)
- [Release Trust](#release-trust)
- [Repository And Dependency Protection](#repository-and-dependency-protection)
- [Repository Secret Scanning](#repository-secret-scanning)
- [Static Analysis](#static-analysis)
- [Security Non-Goals](#security-non-goals)

## Trust Boundaries

Every component is trusted for one job. The table says what each can observe or retain if it is
compromised.

| Component | Trusted for | Can observe or retain |
| --- | --- | --- |
| Application server | Account policy, delegation checks, refresh rotation, device ownership, presence, session allocation, revocation delivery; asking keyd for OPAQUE and capability operations | OPAQUE records; the public user root and its encrypted envelope; delegation certificates and revocations; daemon public identity and binding; account, IP, timing, and bootstrap metadata. Never a password, seed, or terminal key, nor the OPAQUE setup, capability key or VAPID key. |
| Key service (`merkur-keyd`) | The OPAQUE server half and each account's attempt budget, session-capability signing, VAPID signing | The OPAQUE server setup, the capability signing key, the VAPID key, and per-account attempt counts. No network; reachable only by the server's socket. |
| Browser origin and profile | Password entry, OPAQUE client work, root unlock, delegation storage, one-use ML-KEM state, terminal decryption, rendering, input | The selected account and terminal. A profile with a live delegation is a trusted device until its fixed expiry unless revoked. |
| Native terminal client | Password entry, OPAQUE client work, root unlock, sealed delegation storage, one-use ML-KEM state, terminal decryption, ANSI rendering and input | Its selected account and terminal. The local OS and host terminal are trusted with input and output; its delegation has the same fixed expiry and revocation rules as a browser's. |
| Daemon control service | Authenticating the daemon's persistent WSS connection and delivering session and revocation commands | Daemon identity, command contents, timing. Never terminal frames or delegate secrets. |
| WebTransport edge | Admitting only server-ticketed carriers, matching browser and daemon carriers, and splicing bounded frames | The deployment attach-ticket key; rendezvous id, role, daemon id, sizes, timing, and the plaintext capability, ML-KEM, and Noise signaling. Never terminal plaintext or keys. |
| Daemon and Rust dataplane | Permanent identity, user-root binding, delegation tombstones, bootstrap and Noise state, PTY contents, local shell access | The attached terminal and the authorization objects needed to admit it. |
| Image worker | Untrusted image decoding, with no publication authority | One job's encoded input and decoded pixels. A separate executable under Linux seccomp or macOS Seatbelt with a fixed memory arena and bounded pipes; no keys, identity, paths, or unrelated descriptors ([native image API](native-images.md)). |
| STUN responder | Authenticated NAT mapping observations. It keeps no per-source state and originates no connection | The deployment ticket key, daemon endpoints, and probe timing. No account, delegation, session, Noise, or terminal material. |

"Blind" describes the edge's relation to terminal content, not to identity or activity. The
signaling it forwards names the account, delegation, daemon, and session, and its timing
observations are the traffic-analysis surface disclaimed under
[Security Non-Goals](#security-non-goals). Nothing it sees lets it authorize, substitute, or decrypt.
The direct-path manifests and punch outcomes it carries are MACed under the session's traversal
key, so it cannot pin the browser's direct dial to an endpoint or certificate of its own, and the
browser's own direct-path notices (admission done, direct path lost) carry that key's client-side
MAC, so it cannot close a live direct path or release router admission early
([Transport](transport.md)).

The edge does check admission. Every routing preface carries a server-signed attach ticket, and
an unticketed or forged peer is closed before it holds a splice slot, so the relay carries only
sessions the server issued for a machine still linked to an account. A daemon's ticket names its
daemon and expires 90 s after issue; one rides every control lease, so an unlinked daemon, or one
whose control connection is down, stops being admitted within a lifetime. A browser's ticket
names its session and daemon and never expires, because renewal and rebind reach the edge
without the server; it admits nothing without a live daemon ticket for the same daemon, and a
candidate dial whose session has no daemon is answered and closed once the browser has the
answer. A ticket
is admission, not authority: it grants no session and replaces none of the checks above. A
leaked deployment key would let its holder relay through the edge, and nothing more. A daemon's
standby connections, held before any session, follow the same ticket. At most six exist per
daemon, each holding a session task and never a splice slot. Each lasts only until its newest
ticket expires, and a renewal must move that expiry later. A standby claimed as a session's
tunnel passes every check a fresh tunnel's preface does. A spliced tunnel is held the same way:
the daemon restates its preface under each lease's ticket, and the edge closes the tunnel with
`0x4d06` (`ticket-expired`) once its newest ticket expires, so a daemon whose lease stopped
relays nothing past one ticket lifetime, whatever it does with the connection. A daemon ticket names no edge, so any
edge the deployment runs admits it.

Before its ticket verifies, a connection holds only a place in a separate pool of 1024 that is
shared by source network (an IPv4 /24 or an IPv6 /48), never a session task or a splice slot,
and it has 10 seconds from its first packet to present the ticket. While the pool is full, an
address no QUIC Retry has proven is sent a stateless Retry, so spoofed sources hold nothing. A
proven connection takes the place of an unproven one, or of the network holding the most while
its own holds fewer. A flood can therefore fill only that pool, and costs a client one round
trip only while it lasts ([edge README](../apps/edge/README.md#before-the-ticket)). What one
place can make the edge hold is fixed too: 64 KiB of stream credit and as much of datagram
buffer, and stream reassembly keeps no more than a small multiple of the credit its frames
spent, however they are fragmented, gapped or repeated.

Every ticket also names its account as an opaque tenant (an HMAC of the account id), and the
edge shares its session labels, ticketed session tasks, candidate bridges, and process-wide
reliable and finite byte budgets by tenant. In a full registry or task pool, the tenant holding
the most gives up its oldest session or task to a tenant that holds fewer. A full byte budget closes the heaviest tenant's connection with
the largest reservation, so bytes declared and never sent block only their own account. One account
therefore cannot keep another below an equal share, however many sessions its own linked
machine opens. What still bounds a determined attacker is how many accounts they can create
([edge README](../apps/edge/README.md#sharing-between-accounts)).

Control registration holds the database write lock while checking that the authenticated daemon
binding still matches the linked row, claiming its Redis lease and recording its exact ownership
in `daemon_control_owners`. Unlinking cascades that record into
`daemon_unlinks` and a notification wake in the deletion transaction. The existing notification
worker wakes the recorded replica, whose scoped delivery retires its matching
socket, lease and presence before acknowledging the intent; a later relink has a different
connection identity and is left alone. A password reset waits for its allocated revocation
generation and sends it on the old socket before closing that socket. The generation broadcast
wakes pending unlink work as soon as the reset marker exists, including during an active delivery.
An intent whose exact owner is already gone retires without Redis reset state, including after a
database restore. Existing admission tickets
remain valid only until their signed expiry; no new tickets are issued by a retired connection.

The server also serves the browser application. A compromised database or signer alone cannot forge
a user-root signature or a delegate proof. Malicious same-origin JavaScript can: it can capture a
password as typed, ask the stored non-extractable key to decrypt the delegate, and read terminal
plaintext after the client decrypts it. First-load origin integrity is therefore a decisive
boundary; [Release Trust](#release-trust) narrows it without removing it. Display presentation
hints inside the display ciphertext can postpone a GPU submission by at most one frame interval and
cannot suppress a row, advance an ACK, authorize a repair, or extend speculative echo.

## Accounts: OPAQUE And The User Root

The password unlocks the account root. It is never a terminal key, and the server never learns it.

Login and registration are distinct two-phase OPAQUE ceremonies behind one form. The browser sends
both client-start messages to `/api/auth/start`; the server answers both branches with one flow id
and the same response shape, using the OPAQUE fake-record path and secret-HMAC-derived synthetic
material for an unknown username, so repeated starts cannot reveal whether an account exists. A
start does answer with the account's root public key and envelope, so polling one name shows
when they change: a reset or a password change is visible to anyone who knows the name. The
synthetic material for a name without an account follows from `TOKEN_HMAC_SECRET`, so starts
taken on both sides of a rotation of that secret do tell an account from a missing one. A valid OPAQUE
login result selects `/api/auth/login/finish`; only the client's explicit no-login result selects
`/api/auth/register/finish`, and no error switches ceremonies. The flow is consumed atomically on
the first finish. A login finish proves the password through keyd and answers only then with the
account's root epoch and a one-use, two-minute flow bound to the record it proved;
`/api/auth/login/delegation` installs the delegation signed at that epoch under that flow, while
the account still holds that record. Unlocking the root for a management action takes the epoch
from the account's own verified delegation, and the server refuses a statement signed at another.
With `AUTH_ALLOW_REGISTRATION` off, every registration finish
answers `registration_closed` without consulting account existence, because a wrong password on an
existing account also reaches that finish and an existence-dependent refusal would enumerate
usernames.

`AUTH_IDENTITY` names what an account is keyed by; the `users.username` column holds either. Under
`username` it is any 3-254 character name, trimmed and lowercased. Under `email` it is an address,
syntax-checked, lowercased, its domain in ASCII form, and no account exists until the address has
proved it receives mail. The browser learns the mode from `GET /api/auth/policy` before it shows the
form. On the registration branch the browser seals the root envelope, then calls
`/api/auth/register/code` with the flow id. The server extends the flow to ten minutes and records a
six-digit code as `HMAC-SHA-256(TOKEN_HMAC_SECRET, "merkur-email-code" ‖ flowId ‖ code)`, so a
Redis read yields nothing that finishes a registration and a code is worthless outside its flow. A
new address is mailed the code through Resend; an address that already has an account is mailed a
notice that its password was wrong, and its flow records a code nobody was sent. The two answers
are the same response, one send each, so the code step does not enumerate addresses either.
`/api/auth/register/finish` then carries `emailCode`: attempts are counted before comparison, the
sixth destroys the flow, and a wrong code is `invalid_email_code` while the flow stays open.
Code attachment and each attempt mutate their Redis hash together with its expiry or deletion in
one atomic script; interruption cannot leave a permanent code hash. MAC comparison remains
constant-time in the server. Nothing beyond syntax is checked before the send: whether the mailbox exists is settled by the code.

Client registration and login use Argon2id with 64 MiB, six iterations, four lanes, and
the OPAQUE library's fixed salt (`OPAQUE_PASSWORD_STRETCHING`). Every stored registration
record and root envelope is derived through it, so changing it is a hard cutover of every
account: each record is re-registered and its root rewrapped with the owner's password, or
the account is wiped. Browser password stretching runs in a separate worker per finish;
success, failure, or cancellation terminates that realm. The transferable export
key has one mutable owner. Native stretching owns and wipes the Argon2 workspace and its
input buffer. These account operations never run on the terminal frame path. Worker
termination and buffer wipes do not guarantee erasure of every browser-private copy or
immutable password string.

The server stores an OPAQUE registration record bound to the user id and server origin, not a
password hash. The record plus the server setup are still offline-guessing material, so password
strength matters, and the setup never enters the application server: `merkur-keyd`, a separate
process on the app host, holds it and runs the server half of every OPAQUE exchange
([Server Key Custody](#server-key-custody)). The browser pins the server public key as
`VITE_MERKUR_OPAQUE_SERVER_PUBLIC_KEY`; startup compares the compiled pin with the key keyd holds
before migrations, so a stale image fails closed.

The composition root supplies that immutable artifact pin separately from the Effect
configuration provider; runtime `VITE_MERKUR_OPAQUE_SERVER_PUBLIC_KEY` overrides cannot
replace a pin compiled into the executable. Text credentials and credential-bearing Redis
URLs remain Effect `Redacted` values in typed server configuration and are revealed when
constructing the IO or cryptographic adapter. Local supervisors give Vite only public
build inputs and its explicit proxy destination. Configuration source diagnostics contain
key names and ownership only. Local setup preserves durable identity and atomically
persists a validated environment with mode `0600`.

At registration the browser also:

1. generates a random 32-byte ML-DSA-87 user-root seed;
2. derives its public key and the commitment `SHA-512("merkur-user-root-key\0" || rootPublicKey)`;
3. derives a non-extractable AES-256-GCM envelope key from the 64-byte OPAQUE export key with
   HKDF-SHA-512, bound to the user id and server origin; and
4. uploads only the root public key and the AES-GCM root envelope.

A password login reuses a valid local delegation bound to the same user root and epoch
without decrypting the root envelope. Creating a fresh delegation wipes the export key
after envelope opening and the root seed immediately after signing, before vault writes or
subsequent network waits. Registration wipes both after sealing the envelope; a password change
wipes them after resealing it, before session enumeration or the mutation request.

The password is required to create a client delegation and approve a daemon link. Native account
management also requires a fresh root unlock before rename, unlink or session revocation.
A password change (Settings, Account) requires the current password and an active
local delegation; one combined OPAQUE exchange authenticates the old password and registers the new
one, and the browser rewraps the same root seed under the new export key. The authenticated
`/api/auth/password` finish atomically replaces the record and envelope, revokes every other active
browser, queues daemon revocation delivery, and replaces all refresh credentials with one for the
current browser. Auth-start flows are one-use, expire after two minutes, and carry a fingerprint of
the OPAQUE record that completions recheck, so a password change also invalidates logins started
against the old credential.

There is no server-side root recovery: a root seed whose password is lost stays sealed. Changing a
leaked password stops further logins and revokes other browsers, but cannot recover a root seed an
attacker already extracted through a successful login. A lost password and a compromised root have
the same remedy, destructive reprovisioning: a new root, new browser state, and new daemon links.
[Password Reset](#password-reset) is that reprovisioning.

### Password Reset

A password reset gives the holder of the account's mailbox the account under a new password and a
new user root, and nothing the old root authorized. It exists only under `AUTH_IDENTITY=email`:
a `username` server has proved no mailbox, so its four reset routes answer `invalid_request` and
its form offers no reset.

The mailbox cannot reach a terminal. Every daemon binding and browser delegation is signed by the
root being discarded, and the reset destroys them rather than carrying them over. What it can do is
bounded and named to the user before it happens: sign out every browser, unlink every machine, and
delete every hosted box with its files. A machine's shells keep running and it is linked again
under the new root; a box has no other way in, so it is not kept.

1. `POST /api/auth/reset/code` takes the address and opens a ten-minute flow. An address with an
   account is mailed a six-digit code, stored as
   `HMAC-SHA-256(TOKEN_HMAC_SECRET, "merkur-password-reset-code" ‖ flowId ‖ code)`; an address
   without one is mailed a notice and its flow records a code nobody was sent. The response is a
   flow id either way, one send each, so the form does not enumerate addresses.
2. `POST /api/auth/reset/verify` counts the attempt before comparing, and the sixth destroys the
   flow. A match consumes the mailed-code flow and returns a new flow id, which names the proven
   reset, with the machines and boxes the reset will destroy. Only a proven mailbox sees that list.
3. `POST /api/auth/reset/start` answers the OPAQUE registration for the new password with the
   epoch the new root's first delegation must name, the stored `root_epoch` plus one, and the
   delegation's fixed validity.
4. `POST /api/auth/reset/finish` consumes the proven flow and applies the reset in one transaction.

The flow records the account's OPAQUE record fingerprint and root epoch when the code is requested,
and the transaction replaces the credential only on a row that still matches both, so a password
change or another reset in between leaves the flow with no authority. It then replaces the record,
root public key, commitment and envelope and increments `root_epoch`; deletes every browser
delegation, refresh token, revocation record, linked daemon, pending link claim, link token and
push subscription; and records the account's boxes in `box_removals`, from which the server
destroys them. The same transaction queues live-session revocation in `notification_outbox`.
The scoped worker atomically advances the Redis revocation generation once per reset root epoch
and broadcasts it to connected daemons; an interrupted request or lost Redis reply retains the
intent and cannot increment that epoch twice. A box another account's device also names is left alone. The account row,
the subscription (`subscriptions`), `keyboard_settings` and `users.privileged_at` are kept. The session issued for the new
delegation refuses a suspended account, which rolls the whole reset back, and calls off a scheduled
erasure.

After the commit, open browsers receive `browser-session-ended`, the account's revocation
generation is incremented so connected daemons evict their live peers, and the address is mailed a
notice. A daemon that is offline keeps no way back in: its row is gone, so its control proof fails
and no session can be issued for it.

Sign-in, sign-up and reset flows share one key space and each names its kind; a finish consumes the
id it is offered and accepts only its own kind, so a reset flow id completes no sign-in and the
reverse.

## Server Key Custody

The application server parses untrusted input, so the keys whose theft costs most are not in it.
`merkur-keyd` (`apps/keyd`), a separate process on the app host, holds the OPAQUE server setup,
the ML-DSA-87 key that signs session capabilities, and the VAPID key that signs web push, and
performs a fixed set of operations with them over a Unix socket. Code running inside a compromised
server can ask for an operation while it runs; it cannot take a key away, so once the hole is
closed there is nothing to rotate. That matters most for the two expensive keys: replacing the
OPAQUE setup invalidates every password, and replacing the capability key relinks every daemon.

keyd runs as its own system user with no network (`PrivateNetwork=yes`), its keys delivered as
systemd credentials from `/etc/merkur/keyd/`. Before reading them it disables core files, makes
itself undumpable, and it keeps the expanded keys on locked pages of their own, never swapped and
zeroed when released. The server, a dynamic user in keyd's group,
can open the socket (mode 0660) and nothing else of keyd's: not its credentials, its attempt log
or its memory. Root on the host, and the hosting provider, remain able to read any key; keyd
narrows the application server's reach, not theirs.

Every OPRF evaluation under an account's key is a password guess to whoever holds the answer, so
keyd counts them itself and the server cannot reset the count: per account, at most 10 attempts
in any minute and 20 not handed back in any 24 hours, a verified sign-in handing its attempt back.
A compromised server can therefore guess online at that rate, never offline. The count is an
fsynced log replayed at start, so a restart does not reset it. Every name is counted the same way,
registered or not, so the budget never answers differently for an account that exists. Counts live
in an exact table of the 2^20 most recently spent names; a spray of made-up names that fills it
folds the least recently spent name (none spent within three minutes) into a count-min sketch of
unrefunded attempts in four-hour slices, rather than refusing new names. The sketch can only
overcount, so folding never hands an account its spent attempts back, and a name's day count is
its exact attempts plus its sketch estimate. The sketch's changed slices are saved before the log
is rewritten, so a crash between the two, or a rewrite deferred for a full disk, counts a folded
attempt twice, never zero times. The limit is load: from about 750 made-up names a second,
sustained for a day, fresh names start to read as spent, every name alike, and past about 5,800 a
second the table refuses every new name alike.

Nothing the server sends decides which evaluations are guesses or which sign-ins verify. keyd
keeps the SHA-512 digest of each account's current OPAQUE record in a second fsynced log and
refuses an exchange against any other record, so a server cannot verify a sign-in against a
record it made for a password it knows. An account keyd holds no record for is unregistered,
whatever the server says. Records change only through keyd: registration installs the first,
a password change replaces it only after verifying the current password in the same operation,
and a reset replaces it on the server's word, which the owner sees because their password stops
working. keyd writes first and the database second. When the database write fails, or keyd's
answer is lost, the server takes the write back: keyd restores the record the database holds (or
forgets the name) only while it still holds the record that write installed, so a newer write is
never undone. The server fences a socket it gave up on first: keyd numbers connections in accept
order and, once the fence answers, commits no record write from an earlier one. A record write
that fails to reach keyd's log stops keyd, so its log replay is the only account of record
writes. The restore grants nothing a reset or a forget does not. Each start answers both a login
and a registration so the browser cannot tell whether an account exists. Exactly one half runs
under the account's key and costs the attempt: the login once the account is registered, the
registration before. The other half runs under an
identifier no record is ever registered under, so it is no guess. A password change runs both
halves under the account's key and costs two, and only the login's comes back. The login state
never leaves keyd: the server holds a one-use handle, so a captured finish cannot be replayed to
earn a second refund. The registry is seeded once from the database when a deployment first
runs it (`merkur-keyd import-records`, with keyd stopped); the socket offers no import. A spent budget holds password
sign-in, password change and reset for that account until its oldest attempt ages out; browsers
already holding a delegation, and their terminals, keep working.

keyd signs a capability only when its issue time is within 30 seconds of keyd's own clock, so a
compromised server cannot bank capabilities to use after it is cleaned up; each expires at most
five minutes after it was signed. The payload keyd parses is the one the daemon verifies
(`merkur-authorization`'s `parse_session_capability`).

## Browser Delegations

A delegation is what lets a browser profile act for the account without the password: a delegate
key the browser generates locally plus a certificate the user root signs over it.

```text
{userId,rootKeyCommitment,delegationId,delegatePublicKey,
 scopes:["terminal-session","session-revoke"],serverOrigin,
 rootEpoch,issuedAt,expiresAt,signature}
```

The signature uses the FIPS 204 context `merkur-browser-delegation`. Validity is exactly 30 days
(`USER_DELEGATION_LIFETIME_MS` in `packages/shared/src/user-authorization.ts`) and does not slide:
refreshing a token, reloading, or restarting a phone does not extend it. The server permits at most
32 active delegations per account.

| Credential | Lifetime | Bound to |
| --- | --- | --- |
| Delegation certificate | 30 days, fixed | User root, delegate key, server origin |
| Access token (HMAC-SHA-512) | 15 minutes | Delegation id |
| Refresh cookie family (HttpOnly, rotating) | Until the certificate expires | Delegation id |

The refresh cookie is `__Host-merkur_refresh`: `HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/`
and no `Domain`. A browser stores a `__Host-` cookie only in that shape, so no other host under
the registrable domain can set one for the application origin.

The browser stores one active delegation in the `merkur-auth` IndexedDB database, the 32-byte
delegate seed AES-256-GCM encrypted under a non-extractable `CryptoKey` in the same profile. The
key and the delegation it seals are one record, written and cleared together.
Transport unlock expands the seed once, wipes the plaintext immediately, checks the signer's public
key against the certificate, and moves that same-realm WASM key into the session. The handoff wipes
the signer's source slot, and its caller frees the wrapper in every outcome. Account workflows free
the validation key before returning the seed to its caller.
The refresh family's absolute expiry is the certificate expiry, so rotation cannot slide the 30-day trust window.

The trust is scoped to a browser origin and profile, not to a PWA installation, a handset, or a
hardware key. Clearing site data removes the delegation and requires the password again.
`CryptoKey.extractable === false` stops ordinary export, but code running with the origin's
authority can call `decrypt`; the envelope protects against database-file inspection, not XSS.

## Logout, Revocation, And Presence

Revocation exists so a lost browser can be cut off from any other browser, and so the daemon can
enforce that cut without trusting the server to keep enforcing it.

The Sessions tab lists the account's unexpired delegations and can revoke one or all others. Each
row is named from the issuing request's user agent by `@merkur/user-agent`; the name is written once
and carries no authority. "Active" means an authenticated event connection is open, not that someone
is typing; presence never extends a delegation or authorizes access.

The current delegate signs a canonical statement under `merkur-delegation-revocation`:

```text
{userId,rootKeyCommitment,actorDelegationId,
 targets:[{delegationId,expiresAt},...],issuedAt,nonce,signature}
```

The server verifies the actor certificate, signature, exact target set, and replay nonce in one
transaction, marks the targets revoked, removes their refresh families, and appends one durable
outbox item per linked daemon and a browser-notification intent. Redis publication follows the
commit through a scoped worker; pending intents survive interruption, Redis failure and account
erasure. Repeated notifications invalidate exact delegation IDs and are safe to replay.
Access-token verification consults the delegation row, so an
unexpired bearer stops working at once. Every replica sends `browser-session-ended` to the affected
connections and closes them; the account's other browsers receive `browser-sessions-changed`. A
browser receiving that event or a definitive refresh rejection tears down its terminal, clears that
one delegation, and returns to login with a "Session ended" dialog. Network failures do not.

Explicit logout is self-revocation. The signed transaction alone selects the delegation and refresh
families to revoke; the logout route clears the refresh cookie without using it as authority.
The browser signs its own target, keeps only the public certificate and signed statement as an offline
tombstone, deletes the usable delegate before network delivery, and retries the tombstone before any
later refresh or login. First delivery after expiry verifies the certificate at the signed issuance
time and accepts only the signer's single self-target with its exact stored expiry. It persists
the revocation and daemon delivery intent even though the target is expired. This aged path
cannot revoke another delegation or extend a target's lifetime. Refresh, password rotation, logout
delivery and authentication-finish responses share the origin-wide exclusive Web Lock
`merkur-auth-refresh`. The lock covers each cookie-mutating request through response delivery,
including logout retries, so an older logout response cannot clear a newer login cookie. Password
stretching runs outside that lock.

The daemon receives each statement as a `delegation_revoke` control command. The Rust dataplane
verifies the actor certificate and statement, records the tombstone, and evicts affected live,
dialing, and parked peers; the Bun daemon persists the merged set in `~/.merkur/config.json` before
acknowledging. The server replays pending outbox entries when a daemon reconnects, before it becomes
session-ready, and backfills a newly linked daemon with every statement that still has a live
target. Database-generated commit sequences order statements and their daemon outboxes; equal
or decreasing timestamps and random nonce order cannot move a later revocation ahead of its signer. Statements have no maximum delivery age: the actor certificate is verified at the signed
issuance time, and every target satisfies `issuedAt < expiresAt <= issuedAt + 30 days`.
A tombstone denies only while `now < expiresAt`, so a statement can deny nothing more than 30 days
after its actor's certificate expired. Within that reach a backdated statement could still name a
live delegation, so a revoked actor's statements are refused until 30 days past its own tombstone's
`expiresAt`; only an actor that expired unrevoked keeps that window, because a late genuine
statement and a backdated one are indistinguishable. Expired tombstones remain persisted so
replayed delivery still protects against clock rollback. Signature, root, origin, target and
actor-revocation checks also apply to aged delivery.

Config mutations hold one kernel file lock across the fresh read, enrollment or lineage check,
and durable replacement. The lock file stays in place across replacement and removal; the kernel
releases ownership when its process dies. Relinking merges the latest same-lineage tombstones.
A running daemon writes only tombstones into the current matching user-root and daemon identity;
a stale writer cannot replace newer credentials. A definitive link-completion rejection restores
only the enrollment that claim installed and preserves concurrent same-lineage tombstones. If a
newer enrollment has replaced it, rollback leaves that enrollment intact. Link attempts serialize
under a separate kernel enrollment lock; an overlapping attempt is refused before it reads or
stages an enrollment, so rollback cannot restore a rejected concurrent claim.
Revocation persistence continues under the config lock while linking waits for browser approval.

Revocation is not instantaneous when the daemon is offline, and a malicious server can delay or
suppress delivery: an already active direct terminal can continue until its daemon receives the
statement. Once persisted, a tombstone rejects that delegation's proofs even if a hostile server
later replays old session material. Merkur claims no revocation channel independent of the server.

Web-push subscriptions accept HTTPS destinations only on `fcm.googleapis.com`,
`updates.push.services.mozilla.com` and regional hosts under `push.services.mozilla.com`,
subdomains of `push.apple.com`, and subdomains of `notify.windows.com`, on the default HTTPS
port without URL credentials. Registration and every delivery check this restriction;
delivery refuses redirects before any second destination receives the encrypted payload.
Each subscription belongs to the authenticated delegation that registered it. Registration rechecks
that delegation under the database write lock. Revocation deletes its subscriptions in the same
transaction; deletion cascades from the delegation. Each browser account establishment registers
its existing subscription under the current delegation when its local preference is enabled and
permission is granted. The displayed state stays off until registration succeeds; a missing
subscription or registration failure displays off. Bell and failed-sign-in delivery require an
unrevoked, unexpired owner, and token cleanup removes expired subscriptions in bounded batches.

## Linking A Daemon

Linking establishes the permanent trust between an account and a machine. The daemon proves it
holds a fresh identity, and the browser, holding the unlocked root, signs a binding to exactly that
identity. The server brokers the exchange and cannot substitute a different daemon.

The browser offers one command, `curl -fsSL <origin>/install | MERKUR_LINK_TOKEN=<token> sh`,
which installs the daemon and runs `merkur link <origin>`. The five-minute, one-use link token rides
in the environment so `ps` cannot show it. It only lets the daemon open a pending claim, which is
what keeps device-code phishing out: a stranger's daemon cannot open a claim against an account
whose token it was never given.

1. The dataplane generates or reopens its permanent identity and commits to the public claim
   `{linkClaimId,daemonId,daemonIdentityPublicKey,daemonIdentityP256PublicKey,daemonIdentityKeyCommitment,name,platform,identitySealBackend}`
   with a fresh 32-byte link secret.
2. The daemon spends the link token to create a ten-minute server claim and prints the 256-bit
   out-of-band code `<linkClaimId>.<linkSecretBase64url>` as `<origin>/link#<code>`, and as a QR
   code. The fragment never reaches a server.
3. An authenticated browser opens that address, recomputes the commitment locally, and names the
   machine from the verified claim before asking for the password. A malicious server cannot swap
   in another identity without failing this check.
4. The OPAQUE root unlock signs a permanent binding under `merkur-daemon-binding` over the user,
   root commitment, daemon id, identity commitment, server origin, claim id, and issue time, and
   MACs the approval under the out-of-band secret.
5. The daemon polls, verifies the MAC, the root public key, the binding, and its exact local
   identity, writes its configuration, and completes the claim (`pending`, `approved`, `completed`).

The server never receives the raw link secret. It can refuse or delay a link but cannot replace the
identity the browser authenticated. Relinking the same lineage keeps the identity and tombstones.

A hosted box's daemon prints its code inside a VM the server asked a box host to create, so the
code must not travel back through the server in the clear: whoever reads it can answer the claim
with a daemon key of its own, and the browser's root would bind that key. Every box host keeps an
ML-KEM-1024 link key of its own, which never leaves it. The browser pins no host key: its build
pins the box-host authority, an ML-DSA-87 key the owner keeps offline
(`VITE_MERKUR_BOX_HOST_AUTHORITY_KEY`), which certifies each host's link key with a signature under
FIPS 204 context `merkur-box-host-link-key` over the host's id, the application origin and the key
(`merkur_e2e::verify_box_host_link_key`). Before creating a box, the browser asks the server for
the hosts it may go to (`GET /api/boxes/hosts`), verifies each certificate against the pinned
authority and its own origin, leaves out any host whose certificate fails, and encapsulates to
each remaining key. It sends one ciphertext per host with the create request and keeps the
openers. The host that makes the box decapsulates its own, draws 32 fresh random bytes as a host
nonce, and returns the nonce and the code sealed under
`HKDF-SHA-512(salt "merkur-box-link\0", shared secret, box id ‖ origin ‖ SHA-512(ciphertext) ‖ host nonce)`
with ChaCha20-Poly1305, bound to the box, origin and nonce (`merkur_e2e::box_link`); the answer
names the host, and the browser opens it with that host's request only. The nonce is there because
the server decides which request reaches a host and when: it can delete a box and ask for it again
under the same request, so one request can be answered twice with different codes, and without
the host's nonce both would share one key and one ChaCha20 nonce. The server serves the keys and
relays a ciphertext each way, and can neither forge a certificate nor open either; a host the
authority did not certify cannot produce a code the browser opens. A box host is trusted as the
machine's operator, as a local machine's owner is. The browser seals a request to every candidate
host and the server chooses placement, so a compromised host working with the server can bind a
daemon of its choosing for any new box. A certificate carries no epoch or expiry: one made for a
host's earlier link key stays valid until the authority rotates, so revoking a host, or replacing a
host's link key because it leaked, rotates the authority: a new pin in a web release, and new
certificates for the hosts that remain, whose keys do not change. A build without the pin creates
no boxes. The Tamarin theory `tools/tamarin/merkur_box_link.spthy` models this exchange, the
claim it authenticates, a machine's out-of-band code and the authority's rotation, and proves
the code's secrecy and the binding's authenticity (see [Protocol Assurance](#protocol-assurance)).
No daemon API key exists. The first completion queues a device resync in the link transaction,
so open lists load the device with its current presence. Completed-claim replay returns success
without another device invalidation.

An account links as many machines of its own as its plan allows (`PLAN_MACHINES`: 3 on Free, 10 on
Pro, 25 on Ultra; see [Billing](#billing)). The server refuses the approval of one more with
`machine_limit_reached`, in the same statement that moves the claim to `approved` and reads the
plan, so two approvals racing at the limit cannot both pass. A machine counts once linked, or while
its approved claim can still complete; relinking a machine already on the account adds nothing; a
hosted box never counts. Machines linked under a larger plan stay linked when it ends; new links
are refused until the account is back under its limit. An account with `users.privileged_at` set
is unlimited: no machine, pool or snapshot limit and no daily connector job limit, and it buys
nothing, since checkout, plan changes and extra pools refuse it (`account_unlimited`) before
Paddle is asked. It is an entitlement, not authority: the account can do nothing another account
cannot. No route grants it. An operator sets it with `apps/server/scripts/account-privilege.ts`
(`grant`, `revoke`, `show`), which names one account by its unique username. The script needs the
database itself, which in production listens only on the host's loopback, so the authority is
root on the host.

The machine list shows the account's used slots and limit (or unlimited access), using
the same count as approval enforcement. At capacity the server returns no install/link
command; unlinking a machine refreshes the count and command in open machine lists.
Approved reservations count until they complete or expire. Hosted boxes are excluded.
The CLI reports account usage before displaying its approval link and QR code, and stops
with unlinking instructions when a new machine cannot fit. Relinking an existing machine
and linking a hosted box remain allowed by the claim flow at capacity.

## Hardware-Bound Daemon Identity

The daemon identity is what browsers and the server verify every time the machine speaks. Binding
half of it to hardware means a copied disk or a stolen seed file is not, on its own, the machine.

The identity is one fixed pair: a 2,592-byte ML-DSA-87 public key and a 65-byte uncompressed SEC1
P-256 public key, committed as
`SHA-512("merkur-daemon-identity-key\0" || mldsaPublicKey || p256PublicKey)`. Every identity proof
carries both signatures over the same transcript `T` and context `ctx`: ML-DSA with its FIPS 204
context and hedging entropy, P-256 over the prehash `SHA-256(ctx || u64le(byteLength(T)) || T)`
as canonical low-S `r || s`. The custody label is bound by the link-claim commitment; it is
self-reported metadata, not remote attestation.

Custody is one primitive, `KeyCustody` in `packages/merkur-identity-seal`, with the same shape on
every platform. Every custody holds the composite pair; a native client's delegate key uses the
same primitive and ignores its P-256 half. The stored label is `hardware` or `software`.

| Label | Selected when | Where the keys live |
| --- | --- | --- |
| `hardware` | A key chip answers: the Secure Enclave on macOS 14 and newer, a TPM 2.0 at `/dev/tpmrm0` on Linux | P-256 always in the chip. ML-DSA-87 in the chip when it can hold one (*resident*: the Apple silicon Secure Enclave from macOS 26); otherwise the chip seals a fresh 32-byte seed, bound to the P-256 public key, and the expanded key lives in locked memory (*sealed seed*: the Secure Enclave on macOS 14–25, or a T2 enclave that refuses an ML-DSA-87 key, with HPKE `P256_SHA256_AES_GCM_256`, info `merkur-key-custody-seal\0`; a TPM KEYEDHASH object under a deterministic owner-hierarchy primary, with no persistent or NV handles). |
| `software` | Only by explicit `merkur link <origin> --identity-backend software`; boxes always | The 32-byte seed; P-256 derives from it with HKDF-SHA-512 (info `merkur-daemon-identity-p256\0 || u32be(counter)`). Copying the material copies the identity. |

The variant is decided at creation and the material pins it. CryptoKit names no error for an
enclave that cannot hold ML-DSA-87. On macOS 26 an Apple silicon Mac (`hw.optional.arm64`, which
a Rosetta process reads too) holds the key, so a creation failure there fails the link rather
than pinning the sealed seed. An Intel Mac's T2 enclave may lack the key, so any creation error
there selects the sealed seed, a fault included. The material is
`chip || variant || field(P-256 key) || field(ML-DSA key or sealed seed) || SHA-256(all before)`.
The digest is checked before any chip parses a blob. CryptoKit traps on some corrupted
enclave ML-DSA blobs instead of throwing, and corrupted enclave blobs abort the per-user `ctkd`
agent; the digest turns corruption into a refusal. It is not authentication: a writer of the stored
material can already stop the daemon. Windows maps onto the same five chip operations through the
CNG Platform Crypto Provider and is not built.

The dataplane owns the identity CLI and its bounded signing worker; opening a stored identity uses
its pinned label and variant without probing or switching. A chip's signature of either half is
verified before it is returned, so a chip fault fails closed.

A failed or declined sudo and a non-interactive run are not consent to downgrade. Boxes select
`software` because an Incus software TPM is not host hardware isolation. The stored label is pinned:
startup never probes for an alternative, and failure to open it exits the dataplane with code 3 and
stops automatic restart. If the material is lost, `--replace-identity` creates a fresh daemon id and
requires a new root approval.

Hardware custody adds an independent possession requirement. A resident pair keeps both secrets
in the chip, so stealing either needs the chip. A sealed-seed pair does not make P-256 or the
sealing post-quantum: ML-DSA carries the proof's post-quantum unforgeability while its secret is
confidential, and after that secret is stolen the remaining hardware barrier is classical. Expanded
keys live in private `mlock` mappings, wiped before release, and the dataplane sets
`RLIMIT_CORE=0` before processing input. A single bounded signing worker keeps chip latency (an
enclave ML-DSA-87 signature measured 11.7 ms p50, 32.6 ms p99) off the terminal owner loop. The
`tpm-sim` build feature enables a raw TCP `swtpm` transport for test builds only. No custody
protects against active local compromise.

## Native Client Credentials

The native terminal client keeps its account in `~/.merkur-tui`, a directory owned by
its user with mode 0700. Its public record has mode 0600 and contains the origin,
OPAQUE server key pin, username, root public key, signed delegation and the delegate key's
custody (the same `KeyCustody` as a daemon identity). Sign-in creates that key in its custody
before the root certifies it, so no secret of it exists outside custody. Opening verifies the
certificate and that the custody holds the key it delegates to. Hardware failure never changes
the stored label; software custody requires an explicit choice. The client core holds no
delegate key: it asks the host to sign each session and renewal proof and verifies the answer
under the certificate before using it, and the native host signs on a blocking thread while the
session dials. Password entry disables echo and wipes the input buffers, and the
native executable disables core dumps before handling credentials. Growing password or input
buffers wipes the entire replaced allocation before it is freed; consumed input tails and
transient decoded text are also wiped. Headless password entry reads exactly through its line,
so the command stream after that line is not retained in a credential reader. Registration remains
in the browser; native sign-in creates a distinct, fixed-expiry account delegation.

On macOS, access and rotating refresh credentials live in a nonsynchronizing generic
password item in the user's login Keychain, named by the account directory's canonical path,
so removing an account never parses its record.
On Linux, those credentials are AES-256-GCM ciphertext in the account record, with a
key derived from the custody's sealed secret and the profile authenticated as additional
data. A descriptor lock serializes every process through refresh and durable publication;
record updates use a synced temporary file, atomic rename and directory sync. A waiter
reloads the successor instead of spending a rotating credential twice. Account replacement
or removal invalidates an older process's store. Logout signs the TUI's own revocation,
completes it on the server, then removes that account record and its Keychain item.
A record the client cannot parse or verify, or whose credentials or custody material are
missing or invalid, is removed with its credentials and reads as signed out, so the next
sign-in replaces it. Nothing local can use that delegation again; it stays listed until it
expires or a browser revokes it.
An authenticated account-revocation event retires all native transports and waits for
committed account operations before removing credentials and returning to sign-in.

Management reviews the exact machine identity or delegation before asking for a masked
password. OPAQUE unlocks only the stored account's pinned root and epoch; the root is held
only for that operation. Link approval signs the verified claim with it. Rename, unlink
and revocation require the same fresh unlock; session revocation then uses the current
delegation's signed revocation statement. Submitted account mutations complete through
their response even if their dialog closes.

## Daemon Management Proofs

Management traffic is how the daemon registers, heartbeats, and receives session commands. Every
request is signed by the linked identity, so a captured request never grants reusable authority.
Signing runs on the dataplane's blocking worker; Bun requests proofs over IPC and never expands an
identity key. HTTP and control signatures use distinct contexts, `merkur-daemon-http` and
`merkur-daemon-control`.

For the WSS control link, the server sends `{type:"auth_challenge",nonce}` with a fresh 32-byte
nonce owned by that socket; the daemon answers once with
`{type:"auth_proof",signature,p256_signature}` over the daemon id, configured public control URL,
build identification, resume presence id, and nonce. No presence claim, STUN credential, command,
or `registered` response is issued before verification, and registration waits for pending
revocation acknowledgements before the daemon becomes session-ready.

Each management POST signs the daemon id, method, complete public URL, content type, SHA-512 digest
of the exact body, millisecond timestamp, and fresh 32-byte nonce, carried in `x-merkur-daemon-id`,
`x-merkur-timestamp`, `x-merkur-nonce`, `x-merkur-signature`, and `x-merkur-signature-p256`. The
server rejects missing or malformed proof headers before reading the body. For a plausible proof,
it reads and hashes the bounded raw body once, derives the audience from its configured public
origin rather than forwarded host headers, verifies both signatures once, and spends the nonce
atomically with Redis `SET NX PX` shared by all replicas. It rechecks proof expiry after the replay
claim, then decodes and parses only authenticated content. The verified principal belongs to that
exact request and is consumed by its handler without repeating verification. Redis errors fail closed.

| Limit | Value |
| --- | --- |
| WSS authentication deadline, including registration | 5 seconds |
| Pending WSS authentications per replica | 1,024 |
| WSS attempts per source address / verified connections per daemon, per minute | 60 / 30 |
| Management body size | 4 MiB, no content encoding |
| Proof validity / permitted future skew | 60 seconds / 30 seconds |
| Nonce retention | 121 seconds |
| Unverified management proofs per source address / verified requests per daemon, per minute | 60 / 120 |

Before a proof verifies, only its sender's address is charged: anyone can name a daemon, so a
charge to the daemon then would let a stranger spend its budget and keep it from reconnecting. A
proof that verifies hands its sender's charge back, so many daemons behind one address (a box host)
never accumulate it, and only then charges the daemon.

After replay-state loss, keep management HTTP closed for the retention window. On hardware hosts,
no key extracted from disk permits impersonation: a resident pair has neither secret outside the
chip, and a sealed-seed pair's P-256 proof still needs it. TLS remains necessary for server
authentication and confidentiality.

## Session Establishment

A bootstrap turns four independent authorizations into one terminal key: the server authorizes the
pairing, the browser proves its delegation, the user root vouches for the daemon, and the daemon
proves its identity. All four sign the same transcript, so neither the edge nor the server can
substitute any part.

Every connection starts with a fresh 32-byte browser nonce and a one-use ML-KEM-1024 keypair. The
server checks the delegation, daemon ownership, root binding, and presence, then sends the offer
over the authenticated control link with a short-lived ML-DSA-87 capability, payload
`{u,g,b,d,s,k,q,iat,e}`:

| Field | Meaning |
| --- | --- |
| `u`, `g`, `b`, `d`, `s` | User, browser delegation, browser node, daemon, session |
| `k` | SHA-512 commitment to the linked daemon identity |
| `q` | SHA-512 commitment to the exact browser nonce and ML-KEM public key |
| `iat`, `e` | Issue and expiry times |

No browser address is in the capability or the request transcript. For a browser, the daemon
aims NAT-pinhole datagrams only at the address our edge validated on its committed signaling
connection, so neither the browser nor the server chooses where it sends.
The signature uses `merkur-session-authorization`. The lifetime defaults to 60 seconds and is
bounded from two seconds through five minutes. There is no algorithm negotiation, key id, or compatibility reader.

Before encapsulating, the dataplane requires all of:

1. an exact match between `session_auth` and the authenticated control offer;
2. a valid server capability whose `g`, identity commitment, and KEM commitment match;
3. a valid user-root daemon binding for this permanent daemon identity;
4. a valid, unexpired, non-revoked 30-day user-root delegation certificate; and
5. an ML-DSA-87 delegate signature under `merkur-session-delegation` over the complete request
   transcript plus the SHA-512 digest of the canonical certificate.

The daemon prepares the empty Noise message 2 before signing. Its response transcript binds
that exact message, including the responder ephemeral and encrypted static key, together
with the digest of the browser proof, daemon nonce, KEM ciphertext and input resync point.
Both permanent identity signatures authenticate this transcript under `merkur-session-ready`.
The browser verifies the binding and both signatures before decapsulation. Substituting a
Noise responder fails even if the bootstrap PSK is disclosed.

HKDF-SHA-512 combines the ML-KEM shared secret and signed transcript into the bootstrap
Noise PSK. Direct-upgrade and rebind secrets additionally require a private, role-independent
Noise checkpoint after message 2: both `ee` and `es` have entered its chaining key, while
`psk3` has not. A consuming Rust bootstrap owner mixes purpose-separated KEM seeds with
that checkpoint's two private HKDF outputs and binds the checkpoint hash and response
transcript. No checkpoint bytes cross the WASM boundary. This preserves the existing
flights and avoids a signature-to-PSK dependency cycle. Both ends complete
`Noise_XXpsk3_25519_ChaChaPoly_SHA512`. The prologue (`derive_prologue` in
`packages/merkur-e2e/src/lib.rs`) binds the session id, the daemon id, and the hash of the request
preamble. It binds the request rather than the response because the browser writes Noise message 1
in the same flight as its request, before any response exists; the response is bound anyway, because
the PSK is derived over the signed response transcript and `XXpsk3` mixes it before the transport
keys split. The final flight carrying message 3 also proves itself before the daemon reads it:
its MAC is under the new lineage's generation-zero chaining secret with the lineage digest, which
commits to the signed response, so a final injected ahead of the browser's cannot consume the
one-use responder. Terminal channels open only after Noise succeeds.

Merkur owns the record envelope and admits ciphertext records up to 8 MiB including the 5-byte
counter and 16-byte tag; the display codec separately limits frames to 2 MiB. Records are
ChaCha20-Poly1305 under Noise's Split keys and nonce encoding: natively through ring, in the
browser through `wasm_chacha` in `packages/merkur-e2e` (a four-block wasm simd128 ChaCha20 with
the audited `poly1305` crate and a constant-time tag compare). `bun run test:wasm-cipher` pins
it to the RFC 8439 vectors, all Wycheproof vectors accepted by its fixed 12-byte nonce
API, and byte-for-byte to the RustCrypto AEAD reference. Streams and datagrams
use disjoint per-lane nonce spaces with 40-bit counters, and replay windows; a lane fails closed at
its last counter, and counters never wrap. The counter is on the wire whole, except in the short
datagrams of two lanes (display from the daemon; display ACKs and input runs from the browser,
[wire spec](session-wire-spec.md) §7.5). Those carry 7 bits of it in a first byte that is the
record's associated data. The nonce is still built from all 40, and the tag is still 16 bytes:
the receiver tries the counters those bits can name within its replay window, and only the one the
datagram was sealed under authenticates. A sender uses the form only while its counter is within 96 of
one the receiver is known to have opened, so the bits always name it. A forged short datagram costs
the receiver up to nine authentications of its own length where a forged whole one costs one, and has
nine times its chance, which for `L` bytes under Poly1305 is about `9 · 8⌈L/16⌉ / 2^106`. The Tamarin
theory `tools/tamarin/merkur_record.spthy` models both forms, the replay guard they share and the
references below.

A short datagram's plaintext is coded against a header the other end is known to hold, so its length
varies with what changed. What it may not vary with is which character was typed. Characters, record
bytes and which records a client modelled go as plain bits instead of trained symbols, and the
datagram is padded to what the same symbols take with every plain bit set, or to a least length
(`LEAST_RUN_BYTES`, `LEAST_BYTES`). A space typed over a blank cell changes nothing on the screen;
the daemon sends the cell anyway (`restate_passed_cells`), so that it goes out when, as often and as
long as a letter would. An input run's length therefore follows from how many records it
holds and how long they are, and a display frame's, where it writes a few cells, from how many it
writes, where and in what style. What stays visible: whether a character is ASCII, of the
script block last written, or of another; a run of equal cells, which is written once; and what the
length of a compressed row says about its text. In a frame that may be a key's echo it says little:
which form it takes follows from how many cells it writes and where, the cells up to the cursor and in the
row above cost the same bits for any ASCII text, with no context that learnt from the session read for them,
and zeros level the stream ([display invariants](display-invariants.md#compression), which names the
cases left). A key typed over an erased one or before another does not show whether it is the same
one. A space that ends such a row can still shorten it by a byte. A frame that is no echo is coded in full by what the session has
shown, so its length does depend on its text and on whether that text was shown before. Parity is as long as the datagrams it covers. Nothing is parsed before
the tag holds, and a datagram told against something the receiver does not hold is dropped as if lost.
Either end retires a session whose lane has sealed its last counter, and its replacement carrier
runs fresh key agreement.
Traffic keys last for the committed Noise generation; authorization renewal does not evolve
them. A carrier rebind performs fresh key agreement. Merkur claims no recovery from a live
generation's traffic-key disclosure without fresh agreement, and no complete erasure of
historical process memory: owned buffers are wiped where supported, while Snow, provider
internals, compiler copies and browser-private storage can retain secret material. Every
HKDF-Extract in `merkur-e2e` goes through `hkdf_sha512`, which extracts into a buffer it wipes. The
SHA-512 and HMAC states that absorb a shared secret, and the one an `Hkdf` keeps for expansion,
wipe themselves on drop (the `zeroize` features of `sha2` and `hmac`). Stack temporaries inside
those crates are not wiped, and some can recover a key:
- HMAC's padded key block.
- Its inner hash. With the extract's salt public, one more SHA-512 turns this hash into the
  extracted key.
- HKDF's expansion blocks, which are the derived keys.
- SHA-512's message schedule.
An unfinished KEM-bound issuance is never renewed. Recovering after its expiry creates a new
issuance, nonce, keypair, proof and handshake; terminal authorization denial closes the session.
An established lineage instead renews its carrier authorization as described below. The in-session direct WebTransport upgrade proves the
separately derived upgrade key and reuses established Noise.

A session's purpose, `terminal` or `tunnel` ([transport](transport.md#tunnel-sessions)), reaches
the daemon in the server's `session_start` offer, not in the capability or any transcript the
client signs. It authorizes nothing: both purposes give the same delegation the same machine, and a
tunnel peer is refused every terminal channel down to the seal. A server that flips it can only
deny the session, and the client cannot tell that it did. Were delegations ever scoped by purpose,
the purpose would have to move into the signed request commitment.

## Carrier Rebind

Rebind lets a browser survive a carrier change (a phone switching networks or a carrier closing)
without the full server round trip, while still proving it is the same authorized peer.

The session combiner emits a third output beside the Noise PSK and upgrade secret: a 64-byte
chaining secret, `RS`, the only secret allowed to authorize a successor without the server. Within
the rebind window the browser re-attaches to the daemon tunnel the edge still holds. The exchange is
three flights (request, answer, final) and a reconciliation, each authenticated by HMAC-SHA-512
under a use-separated subkey of `RS`: the browser
sends a fresh nonce and a one-use ML-KEM-1024 encapsulation key; the daemon answers with its nonce,
the ciphertext, and the keystroke resync point. Both sides run `RS || ml_kem_shared_secret` through
the bootstrap combiner to produce a new PSK and purpose-separated seeds. The private
message-2 Noise checkpoint then mixes the classical contribution into the new upgrade
secret and `RS'`, just as in genesis. The ordinary `XXpsk3`
handshake runs against that PSK with the prologue bound to the rebind request preamble, pipelined
into the same flights. The final carries an ordered reconciliation query; a fourth flight
authenticates the committed successor before browser publication.

- **The daemon is authenticated by the flight-2 MAC, not by Noise.** Its static X25519 key is
  process-ephemeral and unpinned. A domain-separated answer MAC covers the response transcript
  and Noise message 2. It is verified before the browser publishes the candidate or consumes its
  one-use bootstrap; invalid answers leave the pending attempt unchanged.
- **`RS` is spent only when the successor handshake completes**, never on a valid proof. The edge is
  on-path: if a proof alone spent the secret, replaying a captured request would lock the browser
  out of rebind with one packet. The browser keeps `RS'` and the staged Noise transport tentative
  until the exact-attempt successor commit acknowledgement verifies.
- **Flight 2 is re-emitted byte for byte** on a repeated flight 1, including the resync point, so a
  retransmission cannot authenticate a different transcript.
- **A newer attempt cannot be displaced by an older one.** Each request names its attempt within
  the generation, inside the MAC. A request that is not a retransmission must name a newer
  attempt than any the daemon has seen at that generation, so a captured earlier attempt replayed
  later proves possession yet cannot replace a newer attempt's responder.

Noise message 2 carries no `Psk` token, so both ends send it empty. The daemon retains the incumbent
Noise state through failed successor handshakes and cuts keys only after message 3 authenticates;
`rebind_final` additionally proves the exact message and attempt digest under the tentative
successor secret before the daemon consumes its pending responder. Invalid final proofs leave
that responder intact. Attempt expiry clears both the responder and its held successor secrets.

If the final flight or subsequent daemon traffic is lost, the browser retains both possible
chaining secrets. On its next carrier it sends `session_rebind_reconcile`, binding a fresh nonce,
identities, lineage, predecessor generation and exact attempt digest, with separate possession
proofs under both possible secrets. The daemon keeps only its committed secret. A predecessor
answer cancels that exact pending responder before acknowledging; a successor answer proves it
already committed. A captured query cannot cancel a different pending attempt. The browser
changes its generation only after verifying the matching `session_rebind_reconciled` answer.
An authenticated answer for a different attempt cannot cancel or promote the current
pending attempt, even when both attempts share an incumbent generation and secret.
The final and its query share one FIFO proof stream, so commit acknowledgement adds no separate
query round trip. A later candidate reconciles an uncertain prior cut before preparing a new one.

A rebind reaches no server, so every server check has a local counterpart that fails closed to full
authentication:

| Server check | Local replacement |
| --- | --- |
| Revocation | Tombstones pushed over the control link. A rebind is admitted only while that link was proven current within `REBIND_CONTROL_FRESHNESS_MS` (45 seconds), a little over two renewals of the daemon-control Redis lease (`DAEMON_CONTROL_LEASE_RENEWAL_MS`, 20 seconds). |
| Freshness | An exact generation counter: a lower generation is a replay, a higher one a forgery. |
| Bounded authorization | One gap is bounded by `REBIND_WINDOW_MS` (60 seconds). Each authorization epoch ends at the earlier of its actual signed capability expiry and delegation expiry, and permits `MAX_REBIND_GENERATIONS` (8) carrier commits. |

The constants live in `apps/daemon/dataplane/src/session/policy.rs`. A request that does not
prove possession of the retained chaining secret receives no response. After verifying that
proof, a policy refusal is answered with `session_rebind_refused { reason, mac }`. Its separate
MAC domain binds the reason and the digest of the exact request, including the generation,
identities, nonce, KEM key and Noise message 1. The browser verifies it against its locally
retained request before acting; forged, stale or malformed refusals are
ignored. A generic unsigned `auth_failed` cannot terminate a rebind carrier, including after
its answer is accepted, or an already authenticated issuance carrier; during a fresh issuance's
authentication it ends only that attempt, and recovery requests another issuance. A
`session_ready` that does not verify leaves the attempt for the daemon's own. A refused request therefore
need not wait for the authentication watchdog while its daemon is responsive.

Candidate routing is separate from session authority. The routing nonce in a candidate preface
must equal the client nonce covered by its request MAC. The daemon holds one tentative responder
beside incumbent Noise, binds it to the exact candidate reply owner, and refuses a final from any
other owner. Closing that stream revokes its owner even if its task is aborted. An incumbent proof
can cancel the candidate before the final while incumbent signaling remains live; after the final,
the browser must resolve the possible commit. Data traffic cannot restore closed incumbent signaling.
The edge selects only on the daemon's committed reply stream and only while its exact daemon
attachment still exists. The browser additionally requires the end-to-end commit MAC: the blind
edge has no key-cut authority. Input sequence numbers survive this cut unchanged.

A rebind's flights may instead ride a direct connection to the daemon's listener, which any
source can open. Its first record must be a rebind, reconcile or renewal flight naming a lineage
under its chaining-secret MAC, or a genesis flight 1 matching a pending server offer exactly
(session, nonce and ML-KEM key) before any signature work. The daemon answers nothing before
that check passes, refuses genesis there in silence, and closes a connection whose first record
was neither answered nor accepted, so an unproven connection costs one HMAC or one offer lookup.
Records already queued behind that first one are dropped unread. Until its upgrade proves it, a
direct connection holds a place in a pre-authentication budget of 64, at most 22 from one source
network (an IPv4 /24, an IPv6 /48: two browsers racing every manifest candidate and their
remembered endpoint), never one of the 64 authenticated sessions' slots, so a flood can delay new
direct paths but displaces no session. The edge sees these flights in
clear and can replay one over a direct connection of its own, so a direct connection never
supplies the browser address the daemon offers its direct path against (the edge-proven one
stands) and never carries a manifest before its upgrade. At most, such a replay delays or
blocks the attempt, as the edge already can. The browser dials only an endpoint a MAC'd
manifest named, pinned to that manifest's certificate hash. No edge
attests a routing nonce there, so the connection is bound otherwise: the daemon sends an upgrade
challenge for the successor generation behind its answer, and admits the connection as the
successor's direct path only for a proof under the successor's upgrade secret, read after the
commit. A captured proof names its own connection's challenge and binds no other. The edge
candidate beside it becomes signaling only through `session_rebind_join`, a MAC under the
committed chaining secret over the routing nonce the edge forwarded for that candidate. A join
captured on one candidate selects no other, except through the edge that forwards both nonces and
carries both candidates anyway. The browser attaches data only after the daemon's
MAC-authenticated answer.

### Renewing carrier authorization

An established lineage can obtain a fresh bounded epoch without a new session or key cut. The
worker creates an intent bound to the session, browser, daemon, genesis lineage and fresh nonce.
`POST /api/sessions/renew` authenticates the account/delegation and current daemon ownership,
requires the committed issuance the request names to be that delegation's issuance of that
session, daemon and browser, and signs the intent commitment into a new capability. Reading that
record keeps it for another committed lifetime (24 h), so a session that keeps renewing keeps it.
`POST /api/sessions/stun` makes the same check, and `POST /api/sessions/request/cancel` cancels
only an issuance the caller's delegation made. A renewal allocates no issuance and sends no
daemon control command. The browser delegate signs the capability, intent and canonical certificate;
the current chaining secret then authenticates that signed request and current generation.

The daemon verifies possession before public-key work, then the server capability, daemon identity,
delegation signature, certificate validity, revocation and control-link freshness. Both its wall
clock and a monotonic deadline enforce expiry; wall-clock rollback cannot extend an accepted
epoch. Only a strictly newer server-signed capability expiry installs a new epoch and generation base.
The effective deadline is still clamped to the delegation expiry, including renewals near that
deadline; a fresh grant can replenish carrier changes without extending the certificate.
Replaying the same capability acknowledges its original base without replenishing the allowance.
The cryptographic generation never resets. A MAC-authenticated `session_renewed` binds the exact
request, decision, expiry and generation base. A lost acknowledgement can be retried using the
same signed intent under the current secret after a concurrent key cut.

Browser renewal timers are scheduling aids, never authorization. A verified expiry or generation
refusal triggers renewal and a fresh KEM key on the held candidate. Its routing nonce remains
bound to that candidate; the new KEM key changes the authenticated request transcript. A failed renewal does not
terminate already-live terminal traffic; existing revocation policy remains authoritative. It
cannot extend permission to change carriers. Invalid possession proofs never destroy a lineage,
and exact rebind retransmissions reuse the bounded held attempt without consuming a retry budget.

## Post-Quantum Claim And Limits

The claim is harvest-now, decrypt-later resistance for terminal contents. ML-KEM-1024 (FIPS 203
category 5) protects every session key, with X25519 inside Noise as classical defense in depth.
ML-DSA-87 protects the delegation and binding chain, the server capability, the browser's session
proof, and the daemon's response. Browser, server, and daemon share one implementation, libcrux
through `packages/merkur-e2e`: native in the dataplane, and the `packages/e2e-wasm` build in the
browser and in every Bun process (server, daemon CLI, release tooling).
Merkur is not a FIPS 140 validated module and has had no independent audit. "Post-quantum hardened
terminal sessions" is the intended claim; "provably quantum proof" is not.

Several boundaries remain classical:

- account APIs, browser code delivery, daemon control, and edge transport rely on deployed TLS;
- Web Push is fixed by its standards to P-256 and ES256;
- first-load browser code has no independently pinned post-quantum signature; and
- the first daemon install trusts HTTPS to the origin and GitHub; the printed release-key
  fingerprint is the out-of-band check ([first install](releases.md#first-install-trust-on-first-use)).

A maximum-assurance deployment uses independently provisioned client and daemon images, disables
Web Push and remote OTLP, and provisions the release trust root through offline media.

## Rate Limiting And Trusted Proxies

Rate limits protect the OPAQUE endpoints from online guessing. They are fail-closed Redis limits, so
a Redis outage refuses authentication rather than opening it. Each auth phase is limited per source
address on a 60-second window, the combined start also per normalized username, and account
creation to five per address per hour (a finish that creates no account hands its slot back). Under
email identity, code mail is limited to twenty requests per source address and five messages per
recipient per hour, so the form cannot be used to flood a stranger's inbox. Sign-up codes and
password-reset codes spend the same two budgets.

Beneath these, keyd keeps each account's own attempt budget ([Server Key
Custody](#server-key-custody)), which no Redis outage or server compromise can reset. Its refusal
is `429 attempts_exhausted` with `retry-after`, distinct from the per-source `rate_limited`, so the
sign-in form can say the wait belongs to the account.

A source address is an IPv4 address or an IPv6 /64 (`resolveRateLimitSource`). A host chooses the
low 64 bits of its own IPv6 address, so a key on the whole address would give one subscriber an
unbounded number of budgets. An IPv4-mapped IPv6 address counts as its IPv4 address. A subscriber
routed a shorter prefix holds one budget per /64 in it, as the holder of an IPv4 block holds one
per address. The billing changes (checkout, plan, pools, refund) admit twenty per account per ten
minutes, and browser notice records thirty; these limits are fail-open.

A password-reset code is six digits, and a new flow costs only a mailed code, so its guesses are
budgeted per account as well as per flow: five wrong codes per account per 24 hours across every
flow (`RESET_GUESS_LIMIT`), consumed before the code is compared and handed back on a match. With
that, continuous guessing succeeds less than once in five hundred account-years, and each day of it
mails the owner. Someone who spends the budget keeps that account's reset form locked; signing in
with the password is unaffected.

A sign-up code is budgeted the same way, per normalized address: five wrong codes per address per
24 hours across every flow (`REGISTER_GUESS_LIMIT`), consumed before the code is compared and handed
back on a match, so no one creates an account on a mailbox they cannot read. Someone who spends the
budget holds that address's sign-up for a day.

Hosted-box creation is gated by the account's pools: `POST /api/boxes` refuses with
`box_pools_required` unless the box fits in what the account's plan holds (see [Billing](#billing)),
checked in the statement that records the box. Suspending an account is an update an operator makes
in the database through `users.suspended_at`; the server has no operator route or operator role.
Nothing else has to follow the write: sign-in refuses a suspended account, and the
active-delegation lookup behind every bearer check, refresh, and session issuance matches no
delegation of it, so the account's next request fails. Clearing `suspended_at` lets unexpired
delegations work again, except that a browser which tried to refresh while suspended has lost its
refresh token and signs in again.

The server runs database retention immediately after migrations and every 24 hours thereafter.
A refund record (`billing_refunds`) expires 24 UTC calendar months after the refund. Suspended accounts are erased,
including their identifiers and account-owned rows, after 24 months from `suspended_at`.
Every successful authentication that issues a browser session records `users.last_sign_in_at`
and clears `inactivity_notice_sent_at`; refreshes do neither. Under email identity, 12 months
without sign-in sends an inactivity notice, unless the account's plan still runs
(`subscriptions.ended_at` unset): a paying account is neither noticed nor deleted for
inactivity until its plan has ended. The database records provider acceptance before
starting the 30-day notice period; a failed send leaves the account unscheduled. A sign-in
during delivery prevents that notice from starting a countdown. Username identity has no
verified mailbox, so it never deletes accounts for inactivity.

Retention expiry reads eligibility, records owned hosted boxes in `box_removals`, and erases
the account in one transaction. Cascades delete account-owned rows; box removals remain durable
until the host confirms destruction. A contested box is not queued. No email address is retained
as a suspension tombstone after account erasure. Abuse reports arrive at the contact mailbox,
outside this database; their 12-month retention requires deletion there. Logs, relay data and
performance reports are stored in Axiom; their 30-day retention is a dataset or organization
setting, independent of the database sweep.

`TRUSTED_PROXY_HOPS` has no default. It is the number of trusted proxies that append to
`X-Forwarded-For`; use `0` for a directly reachable server. Overstating it trusts an
attacker-controlled entry; understating it turns the limiter into a denial of service.

Edge registration uses a distinct 64-byte key per edge, canonical HMAC-SHA-512 request
authentication, a timestamp, a nonce, and a Redis replay fence. The key is never transmitted.

## Billing

Paddle sells the plans as merchant of record: it takes the payment, the card details and the tax,
and none of them reach the server. The server keeps which Paddle subscription is whose and what it
entitles (`apps/server/migrations/014_boxes_and_billing.ts`), and every limit a plan sets is enforced in SQL
where it would be exceeded (`entitlement.ts`): machines in the claim approval, quarter pools in
the box insert, and access in the identity read that authorizes a session. A subscription entitles
while Paddle reports it `active` or `past_due`.

- **Access.** An account may use the service while it holds an entitling subscription or is in
  its trial, the first seven days after `users.created_at` (`TRIAL_MS`), and links no more
  machines than its plan allows: three in the trial and on Pro, fifteen on Ultra, plus the
  extra machines it pays for. A mailbox has one trial: sign-up records a SHA-256 digest of its
  `canonicalMailbox` in `trial_mailboxes` with the day it was claimed, which names no account,
  outlives its deletion and expires after 24 months (an unkeyed digest: whoever holds the
  database can test a guessed address against it), and an account whose mailbox is already recorded starts with its
  trial spent (`users.trial_spent`), however its address is spelled. An operator account
  (`privileged_at`) always may. A server without
  Paddle sells no plans, and there the trial never ends. A session request, resume, renewal and
  STUN credential each check access (`accessSql`) in the same read as the daemon's identity, and
  an account without it is refused with 402 `plan_required`, which the browser and the terminal
  app both show as a close that is never retried (`CloseReason::PlanRequired`). Within a pass of
  the billing maintenance loop (five minutes), an account that lost access has every session
  revoked once (`users.access_ended_at`, cleared when access returns): the revocation generation
  rises and each daemon evicts the account's live peers. The daemon control link gives such an
  account no relay: `registered` and every `lease` carry `relay: null`, so its daemons hold no
  edge attach ticket and no STUN ticket, and each dataplane withdraws its edge admission. The
  edge holds every spliced daemon tunnel to its newest ticket, as it holds a standby, so a tunnel
  attached before that closes within one ticket lifetime even if a modified daemon ignores the
  revocation.
- **Binding.** A subscription belongs to the account whose checkout created it, and to no other.
  The server opens every checkout itself (`POST /api/billing/checkout`) and records the
  transaction's id against the account; `subscription.created` and `transaction.completed` name that
  transaction, the server asks Paddle which subscription the transaction paid for, and only a
  transaction in `billing_checkouts` paired that way binds. Paddle copies a transaction's custom
  data to the subscription, but Paddle.js opens checkouts with a public client token and custom data
  of the page's choosing, so the server never reads it. A subscription paid on a checkout no account
  can claim (opened elsewhere with the public token, a second one for an account that already pays,
  or one an erased account left open) is cancelled, then refunded, and logged at error; one bound
  meanwhile by a notification handled beside it keeps both.
- **One change at a time.** An account's billing changes (checkout, plan, machines, pools, refund) run one at
  a time; a second while one runs is refused with `change_pending`. Each reads what the account
  holds, asks Paddle and stores Paddle's answer, and two interleaved could store an older answer last.
- **Notifications.** `POST /api/paddle/webhook` verifies `Paddle-Signature` (HMAC-SHA256 under the
  destination's secret over `<ts>:<raw body>`, any of the `h1` values while Paddle rotates secrets)
  over the exact bytes received, then takes nothing from the body but which subscription or
  transaction changed. For an adjustment it reads that transaction's adjustments from Paddle's
  API (see Refund). Otherwise it reads the subscription from Paddle's API and stores Paddle's answer,
  written only when Paddle's own `updated_at` has not gone backwards. A notification replayed,
  repeated or out of order therefore changes nothing, which is why no timestamp window is applied:
  a replay only makes the server read again. The status is stored even when the items are ones the
  server cannot read, so a subscription Paddle ends always ends here. A failure answers 503 and
  Paddle sends it again.
- **Lowering a limit first.** Ultra to Pro (which includes no box room and keeps the quarter
  pools it buys), fewer extra machines or fewer quarter pools is written to the account's record
  in the statement that checks its linked machines and boxes still fit, before Paddle is asked; a box created meanwhile is
  checked against the lower limit. If Paddle refuses, the server reads the subscription back from
  Paddle. A raise is asked of Paddle first, charged with `prorated_immediately` and
  `on_payment_failure: prevent_change`, and stored from Paddle's answer, so nothing is granted
  before it is paid. Boxes that take more than the account's pools, however that came about, are
  stopped by the maintenance loop and not started again while it lasts. An account with boxes and
  no subscription at all (an operator account whose `privileged_at` was cleared) is the operator's
  to settle; the loop does not sweep it.
- **Refund.** Within 14 days of the first payment an account can refund that payment and end
  the subscription at once, once per account, Paddle customer (which Paddle keys by email) and
  card. It refunds the Merkur service, not server resources used: a first payment keeps what the
  account's boxes held of the room it bought (`PLAN_QUARTER_POOLS`: Ultra's one
  pool; Pro includes none, so its first payment is refunded whole), for as long as they held it, over that room for its whole first period.
  `subscriptions.pool_use` counts it in quarter-pool milliseconds, brought up to date
  (`settlePoolUse`) in the transaction of every box insert and delete and counted only inside the
  refund window; the refund is sent to Paddle as a partial refund of the one line item. A first
  payment whose boxes never held room is refunded in full. Pools bought later in the window are
  not refunded: they were used. The claim in
  `billing_refunds` is written first, so its unique keys hold the limit against two requests at
  once; it outlives the account by up to 24 months. The card is kept as a SHA-256 over Paddle's brand, last four
  digits and expiry, not those values. A cancellation Paddle refuses after the refund is queued and
  retried; a refund Paddle never answered ends the plan too. Paddle approves or refuses most
  refunds after they are asked for, so the claim also keeps the payment, the adjustment's id,
  amount and currency, and its status (`pending`, `approved`, `refused`), read from the
  transaction's adjustments on each notification and, while undecided, on every maintenance pass
  (`followRefunds`), which is also how an unanswered refund is settled. Billing shows that status
  and the account is emailed each change of it (`notifyRefundsEffect`). A refused refund leaves the
  plan ended and the money unreturned: it is logged at error (`billing_refund_refused`) and alerts
  the operator, who settles it in Paddle. Money returned outside the app (a refund Paddle's support gives a
  buyer, or a chargeback) is applied in the same way. On `adjustment.created` or `.updated`, the
  server reads the transaction's adjustments. An approved full `refund` or a `chargeback` on a
  payment for a subscription an account holds cancels that subscription at once. A partial refund
  ends nothing, and neither does a price reduction (§ 327n BGB) of any size, the whole payment
  included: an operator grants one with `apps/server/scripts/price-reduction.ts`, which records
  its Paddle adjustment id in `price_reductions` (a row written before Paddle is asked, so a
  notification that arrives before the answer settles nothing). It also writes the
  `billing_refunds` record, unless the account, customer or card already has one, so the
  once-only limit covers these refunds too. A `credit` ends nothing: it is how an operator
  returns money without ending a plan.
- **Checkout page.** Paddle.js never loads on the app's origin, which holds the account's keys in
  memory: a checkout opens on the website's `/pay` (Paddle's `checkout.url`), which holds no
  secret, in a tab of its own whose opener is cut. The customer portal is Paddle's own signed link.
  The client token the page initializes with is public; the API key and the webhook secret stay in
  `server.env`. Which Paddle environment the server talks to follows from the API key's own prefix,
  and the client token must name the same one.
- **Compatibility notices.** A session needs a WebGPU adapter and WebTransport; the app asks for
  both once a page load, by feature test and never by user agent (`lib/browser-support.ts`). A
  browser without them can still sign up, link machines and buy. The sign-in card says it cannot
  open sessions, and opening a machine shows a card naming the terminal app and the supported
  browsers instead of starting a session. Every checkout carries what Billing's "Sessions in this
  browser" verdict showed (`missing`, empty when it can open sessions). `browser_notices` keeps each notice: the
  place, the missing features, the request's User-Agent header, the release that showed it and, for
  a checkout, its transaction, written before the checkout's address is returned, so no checkout
  opens without one. A sign-in or connect notice is kept once per account, place, browser and
  release. The rows go with the account, and the Privacy Policy names them.

## Secret Profiles

Settings → Boxes holds secret profiles: named sets of environment variables a box receives.
The server stores and relays them and never reads one. The Tamarin theory
`tools/tamarin/merkur_secret_delivery.spthy` models a box's delivery key, the browser's seal and
signature, and the daemon's checks (see [Protocol Assurance](#protocol-assurance)).

- **The account's key.** `deriveSecretVaultKey` (`apps/web/src/auth/user-root.ts`) derives an
  AES-256-GCM key from the user-root seed: HKDF-SHA-512, salt
  `merkur-secret-vault\0<origin>\0<user id>`, info `merkur-secret-profiles`. It is the same on
  every browser that unlocks the root and unknown to the server. Every sign-in that unlocks the
  root stores it non-extractable in the delegation vault record beside the delegation, so a
  browser asks for the password once and drops the key when it signs out. A password change
  keeps the root and so the key; a password reset replaces the root, and the reset deletes the
  account's profiles, which nothing could open again.
- **Profiles.** A profile's name, entries and recipients (the daemon ids of the machines that
  receive it) are sealed in the browser under that key, AES-GCM with associated data
  `merkur-secret-profile\0<user id>\0<profile id>\0<version>`; the browser mints the id. The
  server keeps the ciphertext and a version that moves by exactly one per write
  (compare-and-set), so two browsers cannot overwrite each other unseen. Because the recipients
  are sealed, the server cannot make a browser seal to a machine the user never chose, such as
  one unlinked since. Which version of each profile is current is the secrets index's to say
  (below), so the server cannot serve an older one, or withhold one, unseen.
- **A box's delivery key.** A box's daemon expands a static ML-KEM-1024 key from 64 bytes its
  identity custody derives (`KeyCustody::derive_storage_key`, salt `merkur-secret-delivery`); a
  custody whose secret never leaves its chip has none. After every control registration it
  announces the encapsulation key in a statement its permanent identity signs with both halves,
  ML-DSA-87 and P-256, under `merkur-secret-delivery-key`, over `len||daemon id || key`
  (`merkur_e2e::secret_delivery`). The server checks the signatures against the identity the
  daemon linked with before keeping it. The browser checks them again, and checks that the
  account root signed the daemon binding for that identity, account and origin
  (`verifiedSecretDeliveryKey`), so a server cannot substitute a key of its own for a daemon's
  identity. Nor can it for a daemon id: a browser seals only to the identity the secrets index
  holds for that id (below).
- **The secrets index.** One record per account, sealed under the same key, AES-GCM with
  associated data `merkur-secrets-index\0<user id>\0<version>`
  (`apps/web/src/app/secrets-index.ts`), names everything a delivery may be composed from and
  sent to: each box, by daemon id and the commitment of the identity the root bound it to; the
  daemon ids of the last 1,000 boxes taken off it (`MAX_REMOVED_BOXES`, a bound on the record),
  which are never put back or offered to add; each profile and connection record, by id and
  version; and which connection of each provider is active. Every write that changes any of
  them writes the index's next version in the same transaction (the server's compare-and-set),
  so the index's version is the account's epoch. A write of the index carries the sending
  browser's delegation and its delegate's ML-DSA-87 signature, under
  `merkur-secrets-index-authorization`, over `len||user id || u64be(version) || SHA-512(nonce ||
  ciphertext)`, which the server checks against that browser's own delegation before it stores
  it (`verifySecretsIndexAuthorization`): an access token alone cannot replace the index, and
  with it lock every browser out of the account's secrets. The signature covers the index, not
  the records written with it, so the server, or whoever holds a request body, could keep a
  signed index from a write that was refused and store it alone; the index then names records
  that never arrive, and browsers refuse to write from it, which only the server's own refusal
  to serve could do as well. A browser opens only the records the
  index names at the version it names, takes which
  connection is active from the index rather than from the server's flag, and seals only to a
  box on the index whose root-signed binding names exactly the identity listed. So the server
  cannot add a machine, put another identity under a box's id, have a removed box sealed to by
  listing it again, serve an older record or withhold one, or switch which connection the
  boxes receive; an id it shows twice is never sealed to, nor offered to add. A profile keeps
  each recipient while the box is on the index, so hiding a box during a save does not take it
  out of the profile. A browser keeps
  the newest index version it opened for the account and root in its storage and refuses to
  read or write from an older one (the screen says what the server served is out of date).
- **Boxes the index does not name.** A box made before the index, or one a browser could not
  put on it, is shown on the Secrets screen as not receiving secrets, with Add: the user adds
  it by hand, under the identity its root binding names. Nothing is added unasked.
- **What the index cannot hold off.** A server that kept an older copy of the index together
  with every record it named can serve that copy whole to a browser that has never opened a
  newer one (a new browser, a private window, cleared or evicted storage). That browser cannot
  tell it from the current state: it can seal a box removed since, if the server still holds
  that box's keys, and it composes deliveries from the older contents. Every daemon refuses
  those older contents (the epoch, below) unless it never held a newer epoch or lost its
  record. A box that was offline while the account's secrets changed more than once applies
  whichever of the deliveries sealed for it meanwhile the server sends, as long as it is no
  older than what it holds: a secret added and removed again while it was away can reach it.
- **Deliveries.** A box has one delivery: its profile's environment (at most 8 KiB encoded) and
  the account's active connections (Connections below), as JSON of at most 16 KiB
  (`parseBoxDelivery`, `packages/shared/src/secret-entries.ts`). Each daemon holds a challenge,
  32 random bytes it announces with its delivery key, and the browser seals the delivery to the
  box's verified key under that challenge: ML-KEM-1024 encapsulation, HKDF-SHA-512 over the
  shared secret, the daemon id, the challenge and the ciphertext's digest, then
  ChaCha20-Poly1305 with the daemon id and challenge as associated data. A write carries the
  next version of each profile it changes (two when a box moves between them), the index's next
  version, and a delivery for each box whose environment changes, each the box's next delivery
  revision, composed at the index's new version (its epoch), and lands whole or not at all;
  deleting a profile delivers each of its boxes an empty environment in the same step. The
  server refuses a delivery of any other epoch than the index it leaves. The revision is the
  server's compare-and-set, so two browsers cannot overwrite each other unseen, and is in no key
  or signature. The server refuses a delivery sealed under a
  challenge other than the one the daemon last announced, and sends the latest delivery over
  the control link after each registration and whenever it changes, while it is sealed under
  the challenge the daemon holds. The daemon opens a delivery only under the challenge it holds
  now, and draws and records the next one before it writes anything the delivery carries; the
  server learns a challenge only once it is drawn. So a delivery the server held back, or
  replays, never opens after a newer one applied, and a crash, a failed write or a lost or torn
  record leaves a challenge that nothing sealed before opens under (the record is flushed to
  disk before the files that follow it). The record also holds the epoch of the delivery
  applied, and the daemon refuses a delivery of an older epoch, so a browser served an older
  copy of the account's secrets cannot land it on a box that applied newer ones; a lost or torn
  record starts again from epoch 0, which no delivery is older than. The record names the
  account root the daemon is linked under, so a machine linked again under another root starts
  from epoch 0 too. A delivery the daemon refuses for what it is (its delegation expired before
  the box came back, an older epoch, or an environment it does not accept) keeps the challenge,
  and the daemon reports that delivery's revision as refused; so does a delivery whose files
  failed to write after the challenge moved. The server withholds that delivery, and only it (a
  newer one written since is not marked), and records the delegation that signed it as refused
  until a delivery applies; a browser whose delegation is not recorded seals it again, so each
  delegation tries a refused delivery at most once and a daemon that refuses or fails every
  seal ends the round. A failure of the daemon's own that leaves the challenge where it is (its
  config or record unreadable, its custody failing to open a delivery a delegate signed) is not
  a refusal: the stored delivery stays current, and nothing seals it again. The
  daemon reports the revision it applied and its new challenge; a box whose stored delivery was sealed under a
  challenge it has since replaced is sealed again by the next browser of the account that hears
  of it.
- **Who may write a box's environment.** The server holds every box's delivery key, so a
  sealed delivery alone proves nothing about its author. Each delivery therefore carries the
  sealing browser's delegation certificate and its delegate's ML-DSA-87 signature, under
  `merkur-secret-delivery-authorization`, over `len||daemon id || challenge || u64be(epoch) ||
  SHA-512(sealed)`. The daemon opens a delivery only after checking, against its own config,
  that the account root signed the delegation for this account, origin and root epoch, that it
  is valid now and not among its revocation tombstones, and that the delegate signed exactly
  this delivery at this epoch (`verifySecretDeliveryAuthorization`). The server makes the same check, against
  the sending browser's own delegation, before it stores a delivery, and keeps the certificate
  only in canonical form, so a stolen access token cannot store one a box would refuse after
  every registration; a daemon refuses a delivery it cannot read without dropping its control
  link. A delivery sealed before a delegation expired and applied after it is refused; the next
  save delivers it again.
- **In the box.** The daemon writes the environment to `~/.merkur/secrets.env` and
  `~/.merkur/secrets.fish` (mode `0600`), with a Claude Code connection's token as
  `CLAUDE_CODE_OAUTH_TOKEN` (a name no profile may use), then a Codex connection's
  `~/.codex/auth.json` (mode `0600`, directory `0700`) and `cli_auth_credentials_store = "file"`
  in `~/.codex/config.toml`. Before any of them, `secrets-applied.json` records the next
  challenge and the delivery's epoch with the daemon id and account root they belong to. That record also holds
  the SHA-256 of each `auth.json` the daemon wrote, so a delivery without Codex removes only a
  login the daemon wrote, never one the user made; a torn record still gives up the digests it
  names. The shell integration loads the environment in every new shell, and `merkur env` prints
  it for an open one. A box made from a snapshot deletes the `~/.merkur` files with its
  inherited identity before its daemon starts, and is delivered its own once it links.
  A snapshot is a copy of the box's disk, so it holds the box's environment as delivered,
  readable to whoever holds the box host's pool key; deleting a profile, or a password reset,
  does not reach into snapshots already taken.
- **Unlinking a box.** The browser that deletes a machine first takes it off the secrets
  index, where its id is remembered as removed whether or not it was on it, and out of every profile that names it, since the
  box's root-signed binding outlives the unlink, and refuses to delete it when it cannot open the
  account's secrets or what it was served is older than what it opened before. A box deleted
  from elsewhere (the terminal client) stays on the index until a browser removes it: an honest
  server stops listing it, so it is left out of deliveries, but a malicious server can keep
  showing it, and later saves seal to it. Whoever holds that box's custody material could then
  open them.
- **A new box.** The browser that creates a box puts it on the secrets index, and its daemon on
  the chosen profile's recipients, by the id and identity the box's link approval bound, in one
  write; a browser that cannot open the index refuses to create a box. A box whose daemon has
  not announced a key and challenge yet is left out of deliveries; once they arrive (the server tells browsers with a `secrets-changed` event), any
  browser of the account seals it the current profile.

## Connections

Settings → Boxes, in its Subscriptions sheet, signs an account's boxes in to its AI subscriptions, Claude Code and Codex:
one active sign-in per provider, shared by every box. Only an account whose plan holds pools, or an
operator account, connects (`connections_need_boxes`).

- **The server stores ciphertext.** A connection record holds the renewable material (Claude's
  year-long token; Codex's refresh token with its access and id tokens), sealed in the browser
  under the account's vault key (the Secret Profiles key), AES-GCM with associated data
  `merkur-connection\0<user id>\0<connection id>\0<version>`. The server keeps the ciphertext,
  a version that moves by one per write (compare-and-set), and the times it may know: when
  the connection is due for renewal and when it expires. Making a connection its provider's
  active one, the deliveries that bring it to the boxes, and every later change land in one
  transaction, under the same delivery rules as a profile write.
- **Boxes get a box credential, never the renewable one.** Each box's single secret delivery
  carries its profile's environment and the account's active connections, sealed to that box:
  Claude's token as `CLAUDE_CODE_OAUTH_TOKEN`, and for Codex an `auth.json` with the access
  token, id token and account id and an empty refresh token. A box cannot renew, so a box never
  spends the refresh token, and one stolen box credential lapses with its access token.
- **One renewer.** Codex rotates its refresh token on every use, and two holders of one refresh
  token break each other. The only renewer is a browser of the account: before renewing it takes
  the record's renewal lease (`renewing_until`, two minutes, set by compare-and-set on the
  version, so one browser at a time), and the renewed record's write clears it. Boxes never
  renew, for the same reason. A connection whose renewal came due gets one push to the account,
  and one more if it then expires unrenewed; both carry only the provider and the expiry date,
  and open Settings, Boxes, at its subscriptions. That is all the server learns
  or does about it.
- **Jobs are sealed between the browser and the box host.** Every provider exchange (a sign-in,
  a Codex renewal) runs as a connector job in a throwaway container on a box host, with no route
  out but the host's allowlisted proxy. The browser checks the host's certified link key
  against the box-host authority it pins, encapsulates to it, and binds the channel to the job,
  host, origin, provider and kind and to a nonce the host adds when it starts the job; each
  direction has its own key and a strict counter. The server picks the host, keeps the limits
  (one live job per account, twenty a day unless the account is unlimited, as many per host as the host runs), and relays the
  ciphertext and the host's nonce unread. It holds no key to a job. The Tamarin theory
  `tools/tamarin/merkur_connector_channel.spthy` models the channel (see
  [Protocol Assurance](#protocol-assurance)).
- **The box host sees the credential.** The provider's CLI runs in the host's container, so the
  host operator can read a credential while a job runs, the same trust as any hosted box, and
  the container is destroyed when the job ends or after ten minutes. The application server
  never can.

## Tunnel Sessions

A tunnel session (`transport.md`, Tunnel Sessions) authorizes nothing a terminal session of the
same delegation does not: both reach the machine as its daemon's user, which is why the session's
purpose rides the server's offer and not the capability. Each flow is sealed under keys of its own,
derived from the session's Noise transport (`session-wire-spec.md` §13.1), so the edge carries
flows it can neither read nor tell apart from other streams of the session. A connect flow reaches
only the machine's loopback: an OPEN naming any other address does not decode. An exec runs as
`ssh` runs a command, in the daemon user's login shell, and an SSH flow reaches a server the daemon
starts for that flow alone, in a process of its own so the SSH protocol is parsed outside the
dataplane. That server accepts the `none` method, because the flow already authenticated the
delegation, and its Ed25519 host key is made for the one connection: the tunnel session, not the
key, authenticates the machine, so nothing persists a host key to be stolen or pinned. The
`Host *.merkur` block `merkur ssh --setup` writes therefore turns host-key checking off for those
names alone; its `ProxyCommand` is the only path to them, and a pipe to a local process is not a
network an attacker sits on. The server refuses agent and X11 forwarding and remote forwards, and
its local forwards reach only loopback, `localhost` being 127.0.0.1 and then ::1, never a name
it looks up. A channel's command outlives its channel as under `sshd`: closing the channel closes
the command's terminal, which hangs it up, or its pipes, while `merkur exec`, whose client is gone
when its flow ends, kills the command's group. A signal the client sends reaches the command's
whole process group. Each session is bounded: 32 session channels, 8 terminals and 256 forwards,
with at most 16 sessions on a daemon, so SSH and exec together hold well under the terminals a
machine has.

On the client, the local session agent's socket is 0600 in the account's 0700 directory, and the
agent stops once the store no longer names its delegation, so a logout or a new login never leaves
it serving the old one. A forward listens on the machine's loopback, where, as with `ssh -L`, every
local user can reach it. Every port the agent listens on admits only its own user: on each
connection, on Linux and macOS alike, it reads the connecting socket's owner from the kernel
(`NETLINK_SOCK_DIAG` on Linux, `net.inet.tcp.pcblist64` on macOS) and resets one it cannot place
or another user owns. On Linux, a client that closed its end before the agent looked is refused once
its socket is in TIME_WAIT, which the kernel records as no one's. A box's
ports it serves need no command, and every listener the box user opens is reachable from the
owner's machine while it listens, by the owner's own processes and browser. A forward's or a box
port's first bytes keep a browser page that may not reach it out, as a browser speaks only HTTP or
TLS: an HTTP/1 request, known by its request line whatever its method token, must name a loopback
host (`localhost` or a name under it, an address in 127.0.0.0/8, `[::1]`) at that port, which a name
rebound to 127.0.0.1 never does, and come from no page of another site
(`Sec-Fetch-Site`, or `Origin`) unless it navigates the whole page and only reads; a TLS ClientHello
must ask for no host but a loopback one. A refused connection's flow is reset before the server is
sent a byte; bytes no browser sends go on as they are, and a server that speaks first is heard at
once. A page of another site can still send blind requests over TLS, whose `Origin` the agent
cannot read, to a server it has a certificate for. A tool that names another host is refused just
as a rebound page is, since nothing tells them apart: `curl -H 'Host: …'` or `--resolve`, a local
reverse proxy that keeps the name it was asked for, a phone reaching the laptop through a tunnel,
and a request head past 16 KiB;
`merkur forward --raw` takes its connections unjudged, still only the user's own, and a refused
connection is named in the agent's log. On macOS the router listens on the wildcard addresses,
the only ones a user may take port 80 on there, scoped to `lo0`: its answers leave only through
loopback, so no other host completes a connection, and the owner check admits only the user's own
sockets on this machine. The router on port 80 sends on only a request
whose `Host` names a box port, and refuses one a page of another site sent on the same terms, so
no other site frames a box's page. `PORTS` names loopback addresses only, so a connect flow
it leads to reaches nothing a box's own loopback does not. On the box, the port watcher holds four
capabilities under a user of its own, and its socket is the box user's alone, which is the one user
whose listeners it reports.

## Sensitive Local State And Hard Cutover

`~/.merkur/config.json` is written atomically as mode `0600` inside a mode-`0700` directory. It
contains `daemon_identity_seal: {backend, material}`, the daemon id, server origin, server
session-token verification key, user-root public key and epoch, root-signed daemon binding,
delegation tombstones, shell, and WebTransport port. Protect backups with equivalent permissions.
A machine that receives a secret profile also holds its environment in `secrets.env`,
`secrets.fish` and `secrets-applied.json` beside it, with the same permissions.

The schema is declared once, in a single migration, and changed by hard cut: a change that replaces
an authority drops the superseded rows rather than converting them, with no dual reader, no mixed
authentication mode, and no downgrade. Take a database backup with
`bun run --cwd apps/server db:dump --url <DB_URL> --out <file>` and retain the OPAQUE setup before
starting a new image, deploy server, daemon, and browser build together, relink physical hosts, and reprovision
boxes. Logical backups preserve pending control retirement and exact revocation commit order. The config reader accepts only the sealed identity shape: a config carrying `api_key` or a
single-signature proof is rejected without conversion.

## Speculative Echo And The Prompt Boundary

Speculative local echo paints a keystroke before the round trip completes. It is granted only where
the shell is genuinely reading a line, because painting a character the remote never echoes is a
correctness problem, and painting one during a password prompt is a disclosure problem.

Three gates decide it, and all three must hold:

1. **An open shell-editor boundary.** `OSC 133;B` (prompt end) or bracketed-paste enable opens it;
   `OSC 133;C` (command start), bracketed-paste disable, and `RIS` close it. Any keystroke the
   prediction model does not cover revokes the grant, and closes the boundary itself when its legacy
   encoding contains a byte that can leave the line editor (`\r`, `\n`, `0x03`, `0x04`, `0x1a`,
   `0x1b`), whatever keyboard mode the application enabled. Evidence comes from the VTE parser's
   own callbacks at terminal application, below its synchronized-output buffer; while synchronized
   bytes remain unapplied, old evidence is not current enough to grant.
2. **Kernel PTY state.** A canonical read with `ECHO` off fails closed unconditionally.
3. **The foreground process group equals the spawned shell**, so a program the shell launched
   cannot inherit the grant.

Enter is excluded from prediction on purpose, and the daemon honours the "modelled" bit only on a
record the model can produce: one printable under at most Shift, or Backspace, Delete, Left, or
Right alone. No terminal mode is a fourth gate: the alternate screen and mouse tracking say nothing
about whether a line editor is at the cursor (tmux holds both for its whole lifetime). The decision
lives in exactly two places, `prediction_mode_is_unsafe` in `packages/term-wasm/src/lib.rs` and
`terminalModePredictionRefusal` in `packages/shared/src/terminal-mode.ts`, pinned to each other by
tests; a mode test on the input path would send the key unmodelled and manufacture its own
revocation.

Retracting what is already painted has three causes: an exact-cell contradiction, the 500 ms
prediction lifetime, and the grant clearing. When a grant clears under a program another peer
started, the browser drops the model as soon as the unsafe header arrives, so exposure after a
silent read begins is one network leg. When it clears in answer to this browser's own Enter, the
line is already sealed against further keys, and glyphs typed while echo was on stay until their
echo confirms them or the lifetime retires them; a `read -s` started by that Enter is never painted
into.

### The token, and what it is for

A bare `OSC 133;B` is a claim, not evidence: any program with a descriptor on the PTY can print one.
So the grant that relaxes anything is authenticated. `merkur shell-integration` emits
`OSC 133;B;merkur=<token>`, where the token is a 128-bit value the daemon persists at
`~/.merkur/shell-token` (mode `0600`) and exports as `MERKUR_SHELL_TOKEN` into the shell it spawns.
The comparison is constant-time. The threat this defeats is a remote program forging a prompt
boundary on its own stdout, which cannot read a local file. The token is deliberately not a secret
against other local processes of the same user, which can already write to the PTY. It is stable
rather than rotated, because a rotated token would silently stop matching in every running
multiplexer pane.

### The layer a multiplexer removes

Under tmux, gate 3 (and in practice gate 2) describes the multiplexer, not the shell: the daemon
owns the outer PTY, whose foreground group is tmux's and whose termios is tmux's raw mode. An
authenticated boundary therefore skips gate 3. What still holds: the token proves the boundary came
from a shell Merkur started, command start closes it before anything the shell launches runs, and
every unmodelled keystroke closes it. What is gone: the kernel-side confirmation that the shell,
rather than something it launched, is the current reader. An unauthenticated boundary still
requires all three gates, and the token never overrides a closed boundary or a canonical silent read.

### tmux passthrough

Inside tmux the shell-integration snippet (`apps/daemon/src/cli/shell-integration.ts`) emits the
DCS-wrapped form and configures the running tmux server once per `$TMUX` value, guarded by
`MERKUR_TMUX_PASSTHROUGH`:

| Command | Why |
| --- | --- |
| `tmux set -g allow-passthrough on` | tmux parses `OSC 133` itself and does not forward it; without passthrough the daemon never sees a boundary. |
| `tmux set -s extended-keys on` | tmux reads extended key encodings from its outer terminal only with this on; it then asks Merkur for `modifyOtherKeys` and forwards the keys to programs that request them. |
| `tmux set -as terminal-features ',xterm-256color:hyperlinks:extkeys:sync'` | tmux forwards OSC 8 links and extended keys, and brackets its pane updates in synchronized output, only for a client whose terminal declares the feature, and `xterm-256color` does not. |

The features are read when a client attaches, so a client attached before the entry existed keeps
stripping links until it re-attaches.

## Links And Opening URLs

Terminal output is untrusted, and an OSC 8 hyperlink can show one address and carry another. A link
opens only under three rules.

- **Only `http:` and `https:` open.** The browser parses every target with `URL` first, whether it
  came from OSC 8, a matched URL in the text, or `merkur open`. `javascript:`, `data:`, and `file:`
  targets are inert.
- **A user gesture opens a link, never output.** A hovered link opens on Cmd or Ctrl click, from
  inside that click's handler, with the real target shown beside the link while the modifier is
  held. A matched URL spans rows only where the terminal wrapped it.
- **Programs ask; the user's activation opens.** `merkur open <url>`, named as `$BROWSER` in every
  PTY the daemon spawns, writes `OSC 7780;merkur=<token>;<url>` to `/dev/tty`. The daemon accepts
  it only with the shell token above and only for printable-ASCII `http(s)` URLs up to 2 MiB;
  anything else is dropped silently. A browser with transient user activation opens the URL at
  once; one without it shows a toast whose Open button is the gesture. Requests stay queued in the
  daemon (at most 16) until a client acknowledges retaining one. The terminal client retains
  at most 16 per tab, shows the parsed host and full target for inspection, and opens only
  on Enter in that review. It launches the system opener with a separate URL argument on a
  cancellable task that owns the opener process; terminal output, paste and key releases cannot launch it. Stable request
  identities suppress duplicates across reauthentication, including handled requests.

The token carries the same claim as for prompt boundaries: whatever wrote the sequence could read
`~/.merkur/shell-token`, so it is not remote output. The worst an accepted request can do is open a
web page under the browser’s recent activation policy or the terminal client’s explicit review.

## Terminal Effects

PTY output can request a title, bell, desktop notification or clipboard write. The canonical
terminal parser produces typed events; raw escape strings never cross into a client host.
The daemon carries them through authenticated reliable CTRL as `terminal_ui` (`0x3f`). Titles
and notification fields have a 2,048-byte UTF-8 bound and exclude C0/C1 controls; a notification
title also excludes semicolons. OSC 9 numeric subcommands cannot become host commands; accepted
notifications are reconstructed as fixed OSC 777 notification sequences.

Title admission applies the same text contract before canonical terminal storage. A rejected
title changes neither the current title nor the titles saved by subsequent stack pushes.

The native composer renders C0, C1 and DEL display-cell values as blanks, preserving their
declared column occupancy. Display cells cannot emit host controls; authoritative cells, row
hashes and browser rendering retain their original values. Host effects use the validated
typed channel above.

The current title is sent at authenticated attachment and rebind. Transient effects belong to
attached peers: the daemon retains at most 16 unsent effects with a combined 2 MiB text bound,
and advances offline cursors instead of replaying offline notifications or clipboard writes.
Clipboard messages are copy-only, with `c` or `p` selectors and at most 2 MiB of UTF-8 text;
clipboard queries never expose a client's clipboard to the remote program.

The terminal client forwards its selected tab's title and restores the host's original title on
exit. Bells and desktop notifications may come from any live tab. Clipboard publication requires
the focused, selected live session with no dialog, rechecked when composing the host frame.
The client emits only a fixed base64 OSC 52 write and wipes owned clipboard text and frame
buffers. Headless output reports the byte count without printing clipboard contents; the terminal
client leaves the policy for writes to its own host terminal, whose OSC 52 setting governs it.

In the browser, programs ask and the user's activation copies, as with links. Anything that
reaches the terminal can ask, a `cat` of a hostile file included, so a clipboard effect writes
nothing on arrival: it is held, a newer request replacing it, and offered in a toast that shows
its size and first line with every control and direction override replaced. Copy calls the
clipboard inside its own click; switching sessions drops the request. Browser notifications
follow the account's existing notification preference. Disabling confirms server removal and
browser unsubscription before clearing the browser preference; a failed removal leaves it enabled
and reports the error in Settings.

Clipboard reads initiated by terminal input belong to the originating session and input
controller. Completion pastes only while that controller is alive and that session remains
current; switching machines or destroying the panel discards the pending paste.

## Metadata And Telemetry

Merkur hides terminal contents, not the fact of a session. Plaintext signaling exposes
capabilities, delegation certificates, nonces, ML-KEM public keys and ciphertexts, response
signatures, and Noise handshake messages to an edge operator; none is a reusable key or seed.
Addresses, sizes, timing, reconnects, and duration remain visible.

The browser response uses a strict CSP, `nosniff`, COOP and COEP, no-referrer, a restrictive
Permissions-Policy, and production HSTS. The document's `connect-src` is same-origin; only the
transport worker receives the broader HTTPS permission for runtime WebTransport candidates.
`style-src` carries a `sha256-` source for the inlined stylesheet, read out of the built shell at
server startup so a drifting hash cannot fail silently; `'unsafe-inline'` stays out. The server
stores one per-account preference in plaintext: the on-screen keyboard's arrangement and named
macros (`GET` and `PUT /api/settings/keyboard`), including each macro's display name and ordered
key combinations. Macro taps enter the same ordered input queue as other keystrokes. Each step
uses its stored modifiers and sends a press and release; the Rust dataplane encodes them against
the application's current keyboard modes. The passive offset learner and typing diagnostics,
a behavioural measurement of one person on one device, never leave that browser
(`accountKeyboardSettings` in `apps/web/src/terminal/virtual-keyboard.ts`).

Voice input recognises speech on the device (`docs/voice-input.md`). The Permissions-Policy
allows the microphone to the app's own origin only, and the microphone is open only while an
utterance records. The worker that holds audio, transcripts and the screen-text prompt, and the
recogniser modules (Whisper's and the streaming one) its pthread workers load, are served with `connect-src 'none'`
and a `worker-src` that names only the build's two recogniser modules, so neither can start a realm
with a wider policy; the models are downloaded by a separate worker that never sees audio, and
verified against their pinned SHA-256 before they are used. No speech, partial hypothesis or prompt text reaches the server, the daemon
or telemetry. A committed transcript is terminal input: it reaches the daemon end to end
encrypted in the session, as one `TEXT` or bracketed `PASTE` record, exactly as typed keys or a
paste would, and never the server.

Span attributes are constrained by a type. `packages/shared/src/span-attributes.ts` declares every
key Merkur may set with its value type; an unknown or computed key, or one such as `client.address`,
`url.full`, `user_agent.original`, or `merkur.user_id`, is a compile error, and
`bun run check:span-attributes` checks that nothing bypasses the type. This constrains every process
built from this repository and nothing else: the server relays daemon and browser span batches
without inspecting them, so a modified client could put arbitrary attributes in that stream. A
daemon and a browser are authenticated, not trusted to be unmodified.

| Path | What it carries | Authenticated by |
| --- | --- | --- |
| `POST /api/daemon/traces`, `POST /api/daemon/perf` | Command ids, session ids, command types, phase durations; sent, and accepted by the server, only while the account has opted in to performance reporting | Daemon management proofs |
| `POST /api/telemetry/traces` | Browser bootstrap phase durations, attempt id, device id; sent, and accepted by the server, only while the account has opted in to performance reporting | Browser access token |
| `POST /api/telemetry/error` | A failure class derived from the error's type and name only, never a message or stack | Browser access token |
| `POST /api/telemetry/storage` | Which browser store failed and how, from two closed unions, never a stored value | Browser access token |

No vendor credential reaches a user's machine: the server holds the exporter token, and the
daemon's network surface stays exactly the server and the edge. A `traceparent` on a control
command is matched against a fixed-width pattern before it can parent a span; a forged one buys
nothing but a misleading trace.

## Release Trust

Release trust is what lets an installed daemon accept an update: trust on first use, then a
compiled ML-DSA-87 pin forever after.

Daemon release artifacts are hashed with SHA-512 in one canonical manifest signed by a CI-held
ML-DSA-87 key. The daemon embeds the public-key pin and a monotonic release sequence, and the
updater verifies manifest shape, signature, context, expiry, minimum consumer sequence, artifact
name, size, and hash, and a durable rollback floor before activation. There is no unsigned checksum
or "skip verification" mode.

Staging publishes the verified sequence and manifest hash atomically with the executables.
Directories without valid identity metadata are downloaded again. Every activation, including a
cached release, checks that identity against the current durable and embedded rollback floors
without a network request. The trust-state lock excludes floor advancement until `current` is
swapped; a lower sequence or a different manifest at the durable floor is refused before handover.

Daemons update themselves to the release their server names (`/api/release`), from the server's
own store ([Convergence](releases.md#convergence)). The server chooses which release, never which
bytes: a compromised server can move a daemon forward to a properly signed release no older than its
rollback floor, or hold it back by naming a release it refuses, and nothing else. Because every
daemon converges as soon as its server switches, a stolen signing key reaches every machine at
once rather than the ones someone updates by hand; the custody that protects the key is the
custody that protects the fleet.

The upgrade passes the terminal across `execve` inside one process tree: the dataplane accepts
only its own parent as the new owner (`LOCAL_PEERPID` / `SO_PEERCRED`), the handoff file is created
exclusively in the owner-only `~/.merkur/run` and unlinked before anything is written to it, and the
replayed screen establishes no shell-editor boundary, so speculative echo stays closed until the
shell's next prompt.

A script downloaded from the origin it verifies cannot establish its own trust root, so `/install`
trusts HTTPS to the server for the initial binary and its compiled pin. The installer
prints the pin's SHA-256 fingerprint (`merkur release-key` repeats it), published in `README.md` and
`SECURITY.md` for comparison over a channel the server does not control. Losing or compromising the
release key requires an explicit out-of-band trust-root replacement.

Web builds and deployment bundles use the same key with the contexts `merkur-web-release-manifest`
and `merkur-deployment-release-manifest`. Docker verifies the signed server, migrations, and web
assets against an independently selected commit and pin before packaging. This authenticates
inspected artifacts, not the OS, shared libraries, or container entrypoint. The server and edge
initialize only their `/data` volume as root, then run as UID and GID 10001 with `no_new_privs`;
STUN starts that way. Account settings verifies the server's reported proof pair against the loaded
client's build marker, and an independently trusted local bundle can be compared with
`bun run deployment:check-server` ([signed deployment](releases.md#signed-deployment)). The
verifier is still delivered by the same origin, so the first-load boundary is unchanged.

## Repository And Dependency Protection

These controls keep a compromised dependency or workflow from reaching a release. GitHub automation
is part of the release trust boundary, so its permissions are the point.

`bun run setup:audit` installs the pinned cargo-audit release, and `bun run check:audit` checks
`pnpm-lock.yaml` and every tracked `Cargo.lock` against current advisory databases, rejecting known
vulnerabilities and yanked Rust crates. The [dependency audit workflow](../.github/workflows/dependency-audit.yml) runs on
pushes to `main`, pull requests, daily, and on manual dispatch with read-only permissions and no
deployment secrets. Neither audit installs application dependencies or runs lifecycle scripts.

The CLA workflow runs a commit-pinned action with only its documented permissions and never executes
pull-request code. The checked-in [main-protection policy](../.github/main-protection.json)
requires a pull request, CI, audit, secret scanning, assurance and resolved conversations, applies to
administrators and blocks force pushes. Enforcement requires applying that policy on a
GitHub plan that supports protection for this repository; the policy file alone does not
protect a branch. Full-SHA enforcement rejects any unpinned workflow:

```sh
gh api --method PUT repos/merkursh/merkur/branches/main/protection \
  --input .github/main-protection.json
gh api --method PUT repos/merkursh/merkur/actions/permissions \
  -F enabled=true -f allowed_actions=all -F sha_pinning_required=true
```

The `release-signing` and `production` environments allow only selected `v*` tags,
and tag rules restrict creation to release maintainers. Pushing the protected tag authorizes the
full release. The signing seed is an environment secret available only to the signing job, so a
compromised trusted workflow or runner can forge releases; deployment environments receive no
signing seed. See [CI operations](ci.md).

A release also records, as GitHub artifact attestations, the build provenance of every asset
and an SBOM for each asset that holds code
([provenance and SBOMs](releases.md#provenance-and-sboms)). The job that writes them holds no
secret and signs under the run's own identity, so they add a statement anyone can check
without widening what a compromised workflow could already do: it could attest what it built.

The [Scorecard workflow](../.github/workflows/scorecard.yml) has OpenSSF Scorecard read these
controls from outside, as a stranger to the repository would find them: whether `main` and the
release tags are protected, whether workflows pin their actions and hold read-only tokens, and
whether updates, static analysis, fuzzing, signed releases and SBOMs exist. A failed check is a
code scanning alert. It runs when a workflow or a protection rule changes and weekly, with a
read-only token; a rule only an administrator's token can read it reports as unknown.

Three of its checks report what these controls do not decide. It recognises Rust fuzzing only as
cargo-fuzz's `libfuzzer_sys`, not the Bolero campaigns Assurance runs. It counts changesets a
second person approved, and one maintainer commits to `main`. Its vulnerability check reads every
`Cargo.lock` in the tree and counts a notice that a crate is unmaintained as a vulnerability;
`check:audit` reads the same locks, rejects a vulnerable or yanked crate in any of them and reports
such a notice as a warning.

The [dependency update workflow](../.github/workflows/renovate.yml) is the one automation that
writes to the repository outside a release. It runs Renovate from a digest-pinned image with an
installation token of an organization-owned GitHub App, minted for that run from a key held in the
`dependency-updates` environment, which admits only `main`. The token can push branches, change
workflows and open pull requests. The tag rules keep it from creating a release tag, and it holds
no signing or deployment secret. Renovate updates lockfiles without running lifecycle scripts, and
the only other commands it may run are the ones the workflow lists whole. An update it proposes
merges when a maintainer merges it, after the same checks as any other pull request
([dependency updates](ci.md#dependency-updates)).

## Parser And Ownership Assurance

[`tools/bolero`](../tools/bolero/README.md) runs the actual wire and STUN parsers, the
channel-0x00 signaling decoder, the edge's preface and splice events, the user-authorization
records and session capability, link codes, the NAT-PMP, PCP and UPnP router parsers, the FEC
repair parse and decode, the sealed-frame and content open paths of an established session,
and the terminal display ingress, staging and MZ decode boundaries.
`bun run test:fuzz:smoke` checks encoder seeds and replays a fixed seed;
`bun run test:fuzz:campaign 10000` runs a bounded coverage-guided libFuzzer campaign per
target and retains corpus and crash artifacts; `tools/bolero/corpus` holds a minimised corpus
per target. Tests check canonical framing and re-encoding, authenticated STUN mutation
rejection, that a refused sealed frame leaves the replay window unchanged, that a router
parser reads nothing past its fixed prefix, that a UPnP control path stays one request-line
token, unchanged display authority before apply, released staging budgets and decoder
recovery after rejection. A crash a campaign finds is kept as a regression test beside its
target. Kani proves the NAT-PMP answer, PCP announcement and FEC repair header parses for
every input up to their bounds. Input bounds
and a finite campaign are coverage limits, not proofs of arbitrary hostile input safety.
Bolero has an independent generated workspace and retained lockfile because its generator
pins a dependency version that differs from the production graph. It compiles the original
source with test-only cfgs; no production dependency or binary includes Bolero.

[`tools/ownership-proofs`](../tools/ownership-proofs/README.md) includes the production
custody, lane and edge membership/routing code directly. Three Kani harnesses exhaust
bounded counter-lane custody states. Five Loom models explore routing admission,
attach/detach, retirement and slot destruction with test-only synchronization adapters.
Five negative controls deliberately break those invariants and must fail. Production
uses its existing synchronization and transports. These checks do not prove the complete
cryptographic counter implementation, parking_lot, Tokio, QUIC or the whole application.
Run `bun run test:ownership`, `bun run test:ownership:kani` and
`bun run test:ownership:negative` with the pinned tools described in that README.

`bun run test:miri` (`scripts/miri-tests.ts`) interprets, under
[Miri](https://github.com/rust-lang/miri) on a pinned nightly that `bun run setup:miri`
installs, the tests of the modules whose unsafe code is arithmetic on memory: the FEC lanes,
and the terminal client's input storage. Miri
checks every load, store and borrow those tests perform against Rust's rules, including
Stacked Borrows, and Assurance runs it on x86_64 and arm64, so each SIMD lane is checked on
the architecture that compiles it. A selection that names no test fails. It covers the paths
those tests execute, not every input, and it models no call into the operating system: the
dataplane's PTY, sockets and process handoff, the page locking of keyd and the identity seal,
and the image worker's sandbox and libdeflate are outside it. Two pieces of
memory-arithmetic code are outside it as well. The image worker's fixed heap is the `dlmalloc`
crate, whose own bookkeeping Stacked Borrows rejects before any of Merkur's tests run. The
span recorder's rings pass Miri in their single-threaded tests on Linux, but the test of four
concurrent producers does not finish in the job's time, and on macOS a span's time is read
with inline assembly, which Miri does not interpret.

## Protocol Assurance

Six checks look at the session protocol itself rather than at its parsers.

- **A specification and a second implementation of it.**
  [`session-wire-spec.md`](session-wire-spec.md) states the protocol byte for byte: every
  transcript, derivation, MAC, frame layout and receiver check. `packages/session-spec`
  implements it in TypeScript over `@noble`, written from that document alone. It reproduces
  every committed vector and interoperates with `merkur-e2e` through `e2e-wasm` in both
  roles (handshake, every lane, rebind, reconcile, renewal, content), and each side refuses a
  frame or transcript the other produced with one field changed. A behaviour the two
  implementations disagree on is a defect in the code or in the document.

- **No plaintext on the wire.** `bun run test:e2e:plaintext` (`tests/e2e/wire-plaintext.e2e.ts`,
  in CI's integration matrix) types a random marker into a session as a paste, prints it, and sets
  it as the window title. The harness's delay proxy writes every UDP datagram either peer
  exchanges with the edge to a pcap (`WIRE_CAPTURE_DIR`), and Chromium logs its TLS secrets, so
  tshark removes QUIC from the browser's connections and the check reads what the edge received
  and forwarded: every raw datagram, every decrypted QUIC DATAGRAM and every stream reassembled
  by offset (`scripts/wire-plaintext.ts`). The marker must appear in none of them. Two controls
  keep it from passing on a capture it cannot read: the browser's connections must decrypt, and
  the `session_auth` the browser sends on the plaintext signaling channel must be found in them.
  The daemon's own connections are searched only as raw datagrams, since its TLS secrets are not
  logged; the edge forwards the same sealed frames on both legs.
- **Mutation testing.** `cargo mutants -p merkur-e2e` mutates the session crypto (comparisons,
  bounds, MAC routing, transcript builders) and runs its tests; a mutant that survives is a
  property no test would notice breaking. The crate's own tests kill every mutant that changes
  behaviour except six on secret accessors and the rebind keeper's completion, which the
  client's and the dataplane's tests exercise. The rest are equivalent: formatting, the
  zeroization a drop performs, code compiled only for Kani, bounds an inner function checks
  again, and operators no input can tell apart.
- **Attack tests.** Each attack the model above rules out has a test that performs it and
  asserts refusal with no state changed: a signed response with any field changed or taken from
  another request, a frame reflected to its sender, a frame replayed across lanes or beyond the
  window, a rebind request, final or reconcile from another session, generation or attempt, a
  renewal by a revoked delegation, and a capability replayed within its acceptance window.
- **A security review on every change to these paths.** `.githooks/pre-commit` refuses a commit
  whose staged diff touches the session crypto, the dataplane's session code, account
  authentication, the wire protocol, the Tamarin theories and the code they model, or what a
  tunnel session reaches and admits (its flows and their carriers, commands, SSH server, the box's
  port watcher, the local agent's listeners, the `*.merkur` SSH setup and proxy, and the account
  store the agent's credentials live in)
  (`SECURITY_REVIEW_PATHS` in `scripts/security-review.ts`) unless a review was recorded for
  exactly that diff (`bun run security-review record <report>`, keyed by the diff's SHA-256).
  `.githooks/post-commit` attaches it to the commit as a note in `refs/notes/security-review`,
  which is pushed with the commit, and CI's `security-review` job fails a pushed commit on those
  paths whose note names another diff or is missing. A commit is judged by the paths its parent
  lists and those it lists itself: widening the list asks nothing of commits made before, no
  commit drops a path from review while it changes one, and the gate's own files are on the
  list. The box image's units, which
  give the port watcher its privileges, are the private box repository's, outside this gate.
- **A symbolic model, every lemma proved.** [`tools/tamarin`](../tools/tamarin/README.md) holds
  six Tamarin theories against a Dolev-Yao network, a compromised server, leaked long-term keys
  and broken primitive families, and Tamarin proves every lemma in all six: the 30 of
  `merkur_session.spthy` (genesis), the 33 of `merkur_rebind.spthy` (the carrier rebind), the 14
  of `merkur_record.spthy` (the datagrams sealed under a session's keys), the 19 of
  `merkur_box_link.spthy` (linking a hosted box or a machine of the user's own), the 19 of
  `merkur_connector_channel.spthy` (a connector job's channel) and the 17 of
  `merkur_secret_delivery.spthy` (delivering a box's environment).
  For genesis: an honest session completes, also with the server compromised and with the
  browser's own delegate compromised (`exec_genesis`, `exec_genesis_server_compromised`,
  `exec_kci`). With the server compromised, each end's traffic key stays secret unless that
  end's peer keys leaked or both primitive families broke, each PSK unless the peer keys leaked
  or ML-KEM broke, and either family alone keeps the browser's traffic key; long-term keys
  leaking afterwards expose nothing (`secrecy_browser_key`, `secrecy_daemon_key`,
  `secrecy_daemon_psk`, `pq_secrecy_genesis`, `pq_secrecy_browser_psk`,
  `classical_secrecy_genesis`, `forward_secrecy_genesis`, `forward_secrecy_genesis_daemon`,
  `forward_secrecy_browser_psk`). Browser and daemon agree injectively, and the browser has
  authenticated the daemon's identity key, also after its own delegate key leaked
  (`agreement_browser_injective`, `agreement_daemon_injective`, `daemon_authentication`,
  `kci_delegate_compromise`). A daemon accepts only a root-certified, unrevoked delegation whose
  holder signed that exact request (`browser_authorization_root`,
  `browser_authorization_delegate`, `revocation_authenticity`). Each end's genesis chaining
  secret leaks only through a reveal, that end's peer keys, or both families breaking
  (`handoff_secret_browser`, `handoff_secret_daemon`). For the rebind, at every generation:
  chaining secrets stay secret, by induction over generations (`chain_secret`,
  `chain_secret_daemon`, `chain_secret_browser`); the daemon commits and the browser publishes
  each generation at most once (`commit_unique_daemon`, `commit_unique_browser`); both ends
  agree on the attempt and its key, and a browser cancels only on the daemon's own answer
  (`agreement_daemon`, `agreement_browser`, `agreement_cancel`); the traffic key is secret, and
  stays secret when a chaining secret leaks later (`rebind_key_secrecy`, `forward_secrecy`); a
  direct connection that carried a rebind is bound only by the browser's proof for that exact
  connection under the committed generation's upgrade secret, and an edge candidate is selected
  only by the browser's join for its own routing nonce (`direct_binding`, `join_selection`,
  `join_agreement`); and each step is reachable, up to two consecutive rebinds, a join and a
  direct binding (`exec_answer`, `exec_accept`, `exec_commit`, `exec_rebind`,
  `exec_second_answer`, `exec_two_rebinds`, `exec_join`, `exec_direct_bind`). For the record layer,
  with a short datagram's counter known only as one not yet opened: a receiver opens exactly what
  its peer sealed under that key, lane, counter and form, each counter once, whichever form a copy
  takes; no key seals twice under one nonce, neither form opens as the other, and content is secret
  until that direction's key leaks (`authenticity`, `opened_once`, `nonce_unique`,
  `forms_distinct`, `secrecy`); and a sender names as reference only a datagram the other end had
  opened, which that end reads against the same content (`belief_sound`, `named_after_open`,
  `reference_agreement`, reachable both ways by `exec_reference` and `exec_both_directions`). For
  the box link, against a server that chooses which request reaches which host, how often, and for
  which box and origin: unless the box-host authority the browser's build pins or the link key the browser
  encapsulated to leaked, or ML-KEM broke, no one but that host and the requesting browser learns the code, it is
  the one that host sealed for that request, box and origin, and the user's root binds only the
  identity key of the daemon the host started for it (`code_secrecy`, `code_authenticity`,
  `box_binding`). Under the same exceptions, the box's daemon completes only under the requesting
  user and that user's own root key (`daemon_root_agreement`), and under an honest root only on
  that user's binding of it (`daemon_completion`). With a fresh host nonce, every seal has a key of its own, a replayed
  request's too (`seal_key_unique`). An honest link, a replayed request and a compromised host
  binding a daemon of its own are reachable (`exec_box_link`, `exec_replayed_request`,
  `exec_compromised_host_binds`). A browser encapsulates only to a key its pinned authority
  certified, so rotating the authority retires every key it does not certify again in builds
  that pin the new one (`request_certified`). For a machine of the user's own, whose code the user carries: unless
  the machine leaked its link secret, the root binds only the daemon that showed the code, and
  that daemon completes only under that user's own root key (`local_binding`,
  `local_root_agreement`, reachable by `exec_local_link`). For a connector job, unless the
  pinned authority, the host's link key or ML-KEM fell: what either end sends stays secret, every
  accept has keys of its own, and each end opens only what the other sealed at that counter of
  that job's channel, once (`browser_message_secrecy`, `host_message_secrecy`,
  `channel_key_unique`, `host_message_authenticity`, `browser_message_authenticity`,
  `browser_receives_once`, `host_receives_once`, reachable by `exec_job` and
  `exec_replayed_accept`). For secret delivery: what a browser seals to a daemon's identity stays
  secret unless that daemon's own keys leaked or ML-KEM broke; a browser seals only to a box on
  the account's secrets index, under the identity listed, so what it seals for a box the user
  linked stays secret unless that box's keys or the root leaked or the user took the box off the
  index, and a box off the index is sealed nothing more (`delivery_secrecy`,
  `delivery_secrecy_listed`, `no_seal_after_unlist`, with the unlisting exception reachable by
  `exec_relisted_foreign`); a daemon that pins an honest root applies only what a delegate of
  that user sealed for it under the challenge it holds, at the epoch it was composed at, unless
  that delegate leaked before the daemon recorded its revocation; content never rolls back:
  whatever a daemon applies was sealed after the delivery it holds, a lost record included, and
  each challenge applies once; and nor does the state it was composed from: what a daemon
  applies after a delivery has no older an epoch unless the daemon lost its record in between
  (`delivery_authenticity`, `no_content_rollback`, `applied_once`, `no_epoch_rollback`,
  reachable by `exec_delivery`, `exec_two_deliveries` and `exec_reset_then_delivery`, with the
  lost-record exception reachable by `exec_older_epoch_after_reset`). The remaining lemmas are
  helpers the proofs reuse (`key_*`, `request_secret`, `*_step_keys`, `*_keys_secret`,
  `*_after_open`, `challenge_*`, `epoch_floor`,
  `host_link_secret`, `local_link_secret`, `approval_origin`, `daemon_prk_secret`, `daemon_ck2_secret`,
  `daemon_noise_secret`, `d_order`, `b_order`, `d_created_order`, `b_created_order`,
  `d_use_created`, `b_use_created`, `secret_owner`, `send_order`, `opened_kept`, `belief_formed`).
  The join between the session and rebind theories, that a completed genesis is the rebind theory's starting state, is argued in the README rather than
  proved by Tamarin, since a combined theory does not finish precomputing. The README lists every
  lemma with its step count, and each abstraction (one composite signature, an ideal KEM, Noise
  reduced to its `ee` term) with the code it stands for. The theories cannot drift from the code
  unnoticed: `tools/tamarin/proofs.json` pins each proved theory and the code and wire spec it
  models (`THEORIES` in `scripts/tamarin.ts`) by SHA-256, and `bun run check:tamarin`, in
  pre-commit and CI, refuses a commit that changes either without `tamarin:prove`, which records
  only when every lemma verifies with the pinned Tamarin and Maude, or `tamarin:confirm` with the
  reason the modelled protocol is unchanged. CI proves every lemma again for any theories, proofs
  or gate it has not yet seen pass in full.

## Dependency Source And Audit Policy

`bun run setup:dependency-policy` installs pinned cargo-deny and cargo-vet releases.
`bun run check:dependency-policy` enforces the license, source, wildcard and prohibited
TLS-backend policy in `deny.toml`, then requires cargo-vet coverage for the locked
production dependency graph. The license allowlist names third-party licenses only:
Merkur's AGPL-3.0-only crates pass as unpublished workspace members, which
`[licenses.private]` skips, so an AGPL crate from anywhere else is refused, and a new
first-party crate needs `publish = false`. The dependency audit workflow also checks diagnostic
workspaces and runs ten offline policy controls. Advisory scanning remains a separate
`check:audit` gate; cargo-vet's review coverage is not a vulnerability database.

cargo-vet coverage comes from three places, and only the first two are review. Audits
imported from every organization in cargo-vet's public registry (`[imports]` in
`supply-chain/config.toml`) cover the crate versions those organizations reviewed. Merkur's
own audits in `supply-chain/audits.toml` record what was reviewed here. Every other crate
passes on an exact-version exemption: it was in the graph when the policy began, and nobody
here has reviewed it. A new version of an exempted crate is reviewed as the diff from its
exempted version (`cargo vet diff`) and recorded as a `delta` audit from that version, which
stays exempted as the delta's base; moving the exemption to the new version would record a
review as no review. `cargo vet prune` drops an exemption once imported audits cover it.
No publisher is trusted wholesale, so every new version still needs one of the three.

`bun run check:js-dependency-policy`, the last step of `check:dependency-policy`, holds
`pnpm-lock.yaml` to the same kind of policy. Every package resolves from the npm registry
under a sha512 integrity, and a workspace names a dependency only by exact version, caret or
tilde range, catalog entry or workspace. The lockfile records no licenses, so the check
installs it into `target/js-dependency-policy` with scripts off, for every OS, CPU and libc
any locked package names, and reads each installed manifest. A license must be an SPDX
expression the allowlist in `scripts/check-js-dependency-policy.ts` grants.
`LICENSE_EXCEPTIONS` admits a named package under one exact expression, together with the
platform binaries it lists as optional dependencies. `onlyBuiltDependencies` in
`pnpm-workspace.yaml` is an explicit empty list, so no dependency runs an install script, and
a name added there must belong to a package that has one.

`supply-chain/config.toml` imports review evidence from Mozilla, Google and the Bytecode
Alliance. Existing versions without complete evidence have explicit exact-version
exemptions marked unaudited. An exemption is not an audit or a security certification;
a new unreviewed version fails. Modified vendored patch crates are first-party and cannot
inherit upstream registry audits. Policy updates must review the actual dependency change
and its source rather than automatically refreshing exemptions or trusting publishers.
Renovate's pull requests are held to this: it never writes `supply-chain/`, so one that changes
a locked crate version stays red until that review is recorded on its branch.

Advisory scanning reads registry packages. The vendored patch crates have no registry source in
`Cargo.lock`, so `cargo audit` does not match advisories against them; Renovate reads each one's
upstream name and version from its manifest and raises upstream advisories and releases for it.
`.cargo/audit.toml` ignores one advisory, RUSTSEC-2026-0387 (crypto-bigint 0.5's
non-constant-time arithmetic): its only copy is the elliptic-curve 0.13 that opaque-ke and voprf
link into `merkur-client-native`, whose OPAQUE suite is Ristretto255 and never calls it. The
daemon identity signs P-256 through p256 0.14 and crypto-bigint 0.7. `pnpm-workspace.yaml`
ignores one advisory, GHSA-fc5q-39xc-vjpf (picomatch's extglob ReDoS, with no fixed release):
every copy is build tooling (vite, tinyglobby, unocss, `@rollup/pluginutils`) matching globs
this repository writes, and nothing shipped compiles a glob from outside input.

## Repository Secret Scanning

Secret scanning stops a credential from entering history, where removing it later would require a
rewrite. It runs locally on every commit and again in CI.

`bun run setup:hooks` (also run by `bun run setup`) installs the native TruffleHog release pinned in
`scripts/trufflehog.json` into the Git common directory shared by linked worktrees, and enables the
tracked `.githooks/pre-commit` through `core.hooksPath` without replacing another hook
configuration. The hook, also `bun run check:secrets`, scans the complete staged contents of added,
modified, renamed, and type-changed files by exporting blob ids from the index into a private
temporary directory, so partial staging and `git commit -a` scan the bytes being committed. A
missing or mismatched scanner, verified or unknown findings, and nonzero scanner exits block the
commit. Findings show detector names and locations, never values. Local hooks can be bypassed, so
CI stays enabled.

[Secret scanning in CI](../.github/workflows/secret-scanning.yml) runs the pinned TruffleHog on
pushes and pull requests over the changed commit range, and on manual dispatch over the full
history, with read-only access. It fails on verified credentials, candidates whose verification
errored, and scanner errors. Unverified candidates do not gate, so a passing scan is not proof the
repository holds no secrets. Reviewed dummy credentials may carry a line-local `trufflehog:ignore`
comment with an explanation; nothing is excluded globally. For a local history audit:

```sh
trufflehog git file://. --results=verified,unknown,unverified --fail --fail-on-scan-errors --no-update
```

TruffleHog verifies candidates against their providers. Treat scan output as sensitive and revoke an
exposed credential before removing it from source.

## Static Analysis

[CodeQL](../.github/workflows/codeql.yml) analyzes TypeScript and Rust without a build, and the
workflows and Python tooling, on pull requests, on `main` once CI has finished and weekly. Each
language runs CodeQL's `security-extended` queries; alerts go to code scanning, which marks a pull
request that adds one. The scan follows data across files, which the per-file lint gates do not. Rust is
extracted with `test` off, as a release build compiles it: `#[cfg(test)]` items and `#[test]`
functions are not analyzed, and `#[cfg(not(test))]` code is. A file no crate reaches on the Linux
host, such as a module only macOS, WASM or `cfg(test)` declares, is still parsed whole without its
cfg evaluated, so a test inside one can raise an alert.

CodeQL does not model Merkur's frameworks, so a model pack for each language in
[`tools/codeql`](../tools/codeql), which the workflow installs into that language's analysis,
describes them:

- Elysia route, hook and WebSocket handlers are remote input; Bun's `file` and `write` paths and
  Kysely's `sql.raw`, `sql.lit` and `CompiledQuery.raw` are injection sinks.
- Datagrams and stream reads through `quinn`, `wtransport` and Tokio UDP are remote input. A size
  decoded from them, an integer's `from_{be,le,ne}_bytes` included, reaching `Vec::with_capacity`, `vec![_; n]`, `resize`, `reserve` or a `BytesMut`
  allocation is unbounded unless an upper-bound comparison or `min` caps it first.

Merkur's own queries in [`tools/codeql`](../tools/codeql) check the invariants this document
states, keyed on the types and functions that carry them rather than on names. A query with an
upstream id replaces CodeQL's of that id:

| Query | Holds that |
| --- | --- |
| `merkur/js/redacted-value-exposure` | A value taken out of Effect's `Redacted` reaches no log, span attribute, error, failure or response; a hash or HMAC of it may. |
| `merkur/js/mac-non-constant-time-comparison` | An HMAC tag is compared with `timingSafeEqual`, never `===`, `==` or `Buffer.equals`. |
| `merkur/js/unvetted-navigation` | Data a worker posts to the main thread opens a window or moves the page only through `openableUrl` ([links](#links-and-opening-urls)). |
| `merkur/js/bun-command-injection` | Remote input chooses neither the program `Bun.spawn` runs nor a `Bun.$` command's `{ raw }` text. |
| `merkur/rust/tag-variable-time-comparison` | An HMAC or Poly1305 tag is checked with `ring::hmac::verify` or `ct_eq`, never `==` or `PartialEq`; a test's `assert_eq!` is exempt. |
| `rust/hard-coded-cryptographic-value` | No constant reaches a key, nonce, IV, salt or password. Exempt: a buffer the next statement overwrites whole by `copy_from_slice`, a `ring` fill whose error reaches `?`, or `Entropy::fill`; the salt of `hkdf_sha512` and `derive_storage_key`, which HKDF takes as public; and what a test writes. |
| `js/missing-origin-check`, `js/client-side-request-forgery`, `js/user-controlled-bypass` | A `message` a window receives is remote input, and its handler checks the origin. Exempt: a module that types its global `declare const self: DedicatedWorkerGlobalScope`, since only the same-origin document that created a dedicated worker can post to it. |

The suite a language's job names is everything that job runs: the code scanning configuration turns
CodeQL's default suite off, so a query Merkur replaces does not also run in its upstream form.

No workflow checks out a commit an event names. Assurance and CodeQL start on `main` when CI
finishes, and each job there takes the default checkout, which is `main`'s newest commit, and runs
only when that is the commit CI built; an older commit's run is skipped, and the newest commit's
own run covers it. CodeQL's Actions queries and Scorecard both report a checkout reference that
reads `github.event.workflow_run`, whatever condition guards the job.

Each query and model has fixtures beside it whose lines carry the alerts expected of them; the
`Query tests` job fails when a query stops reporting one or reports a safe case. The CodeQL bundle,
and with it the libraries the queries compile against, is the one the pinned
`github/codeql-action` installs.

Commits land on `main` before its CodeQL run, so `bun run preflight`, whose pass the pre-push hook
requires, runs the JavaScript and Actions analyses first (`check:codeql`,
`scripts/codeql-local.ts`): the same bundle, suites, models and `paths-ignore`, over the JavaScript
and TypeScript the push changes, and over every workflow and composite action when it changes one,
failing on any finding the push introduces. One the push's base has too, by the fingerprint code
scanning tracks an alert with, is an open alert already and does not fail it. It extracts only the
changed JavaScript and TypeScript, so a flow through another file is left to the workflow. `bun run
setup:codeql` installs the bundle the workflow's pinned action names, verified against the
release's SHA-256, into the user cache directory, one directory per action commit.

## Security Non-Goals

Merkur does not protect against:

- compromise of the browser profile, same-origin application code, daemon host, or local shell;
- a malicious server suppressing daemon revocation delivery or denying service;
- traffic analysis or denial of service by infrastructure that can observe, drop, delay, or reorder
  connections;
- account takeover through an exposed password, refresh cookie, live delegate, or classical
  management-plane TLS session;
- linking a daemon host controlled by an attacker; or
- cryptographic implementation defects or future breaks in the required primitives.

Password changes, password reset, remote browser-session revocation, self-revoking logout, device
deletion, daemon relinking, and offline release-root reprovisioning are the recovery controls for
their respective credentials. Exercise them rather than assuming an exposed
30-day delegation will expire soon enough. A password change cannot revoke an already extracted user root;
root compromise requires the destructive reprovisioning a password reset performs. Under email
identity the account's mailbox is therefore a credential too: whoever reads it can unlink the
account's machines and delete its boxes, though never open a terminal.

Browser NAT traversal is bounded work aimed only at the address our edge validated on the
committed signaling connection. Private and local helper destinations are refused. The
ordinary punch is four one-byte datagrams aimed at the daemon's own port number and the next
one, under a per-destination cooldown and global token bucket. Router admission adds one
bounded TFTP read request or an initial SIP/SDP request per independently owned mechanism binding,
addressed to that same validated public IP, using only its address family. An IPv4 carrier
cannot authorize preparation toward an unobserved IPv6 address. The SIP media listener
exclusively reserves its even RTP/RTCP pair; the coordinator retains silent companion
reservations after candidate retirement because router-side expiry is not observable. The reservation set is bounded and
reused only by owned SIP media pairs on the same local address, family and interface. A
requested media port is never treated as a verified lease.

A SIP allocation observation reads a returning error under the exact signaling tuple and
offer ID. Complete media fields must name the independently observed public address; a
quoted address or nonce alone grants no authority. A missing observation can lead to explicit
first-hop mapping acquisition. A live inner media pair authorizes one further SIP offer to
the same validated browser IP, with the granted intermediate endpoint in SDP. Only a matching
outer allocation can be published as a public helper candidate. Grant custody spans pending
acquisition, renewal, authenticated use, listener retirement and deletion. These operations
run outside terminal I/O and cannot bypass the existing direct-upgrade proof. The binding's
completed `admission` claim permits one fresh constructor at a previously failed tuple; it
grants no address or peer authority and cannot admit terminal traffic. Closing an unauthenticated
connection releases only its exact reservation. Upgrade promotion commits that exact connection's
claim after proof verification and serializes against its release; authenticated custody remains
immutable.

Native peer checks have separate address authority. The authenticated session API issues a
short-lived STUN ticket and requester integrity key, and delivers a separately derived
observation-verification key to the exact daemon session over its acknowledged control link.
The registration also binds the committed rebind counter and a monotonic discovery-generation
floor. Older or conflicting registrations cannot replace current authority, and an exact
duplicate cannot extend its deadline. Progressive candidate snapshots can reuse an unexpired
ticket above its generation floor.

The requester never receives that verification key. A native discovery request asks the STUN
responder for a receipt covering the ticket, transaction, observed source tuple and observer.
The observer is its bound socket identity, including a wildcard or private bind address; it is
metadata rather than a routing candidate. Native discovery checks the actual response source
against the exact observer endpoint it addressed. Only the observed mapping and advertised
public client target authorize proactive checks.

The daemon verifies that receipt and the current session's credential before proactively
checking a claimed public client address. A claimed lease may name another port at that
receipted IP; it becomes usable only after a check round trip. Local candidates do not authorize
unsolicited daemon probes into the client's private network.

Native candidate and offer transcripts are authenticated under purpose-separated derivatives
of the hybrid-bound direct-upgrade secret. Check keys bind their candidate generations and
socket identity; opposite directions use different keys. Invalid or unknown checks receive no
reply, and authenticated replies cannot exceed their requests. A reply is what lets the peer dial
a tuple, so a side answers a source it checks only after it has sent a check request of its own on
the tuple that answer will use, and the daemon answers a public source
only when it also checks it; a private source still gets a reply without an unsolicited probe.
Observations, leases and
received requests do not admit terminal traffic: the native client must complete a check from
its QUIC binding and then the existing certificate-pinned direct upgrade. Committed rebind,
session retirement and network generations revoke stale check ownership through a synchronous
send barrier before asynchronous task cancellation. The barrier removes pending response
registrations too; stale work gains no authority over another session's carrier. The browser's
ordinary discovery and helper policy does not consume native candidate claims or receipts.

Native UDP sockets use a wildcard bind and stable port per address family. The native send wrapper
removes Quinn's source-address override, leaving source and interface selection to kernel route
and VPN policy for each packet. Interface metadata supports router mappings but grants no routing
authority; neither it nor a wildcard bind supplies candidate evidence. An observer and a peer may
take different routes, so actual observation receipts and completed peer checks establish the
respective tuples. Mapping maintenance uses the concrete local address recorded with an actual
STUN response, and a mapping candidate requires observer evidence for that source. Route hints
invalidate discovery and checks; they do not replace transport evidence for a live carrier.

At most 32 peer cohorts prepare or retain helper bindings, each within the ten-candidate
manifest bound; every listener shares the existing 64-session capacity. Each helper claim
binds its socket/interface, browser family and address, authenticated peer/session, rebind
counter, manifest generation and daemon network epoch. A send does not prove router
acceptance. Direct admission still requires the session-derived upgrade HMAC and all three
logical streams, after capability, delegation and Noise authentication established the
session. Stale claims cannot displace a successor. Cancellation and listener retirement are
scoped to exact connection IDs and preserve another session's authenticated carrier.
