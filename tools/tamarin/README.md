# Tamarin models of session bootstrap, carrier rebind, the record layer, daemon linking, connector channels and secret delivery

Six symbolic (Dolev-Yao) theories, proved with [Tamarin](https://tamarin-prover.com) 1.12 and
Maude 3.5. Every lemma in every theory is proved; the tables below give each one's step count.

- `merkur_session.spthy` covers how a terminal session is established between a browser and a
  daemon (genesis), up to the lineage each end installs: a genesis chaining secret, which the
  adversary may also reveal. Its handoff lemmas prove what the rebind theory starts from.
- `merkur_rebind.spthy` covers the carrier rebind that re-keys a session without the server:
  every rebind flight, the commit, reconciliation, and chaining across generations. A `Setup`
  rule installs the lineage genesis hands over, and the adversary gets the one value genesis
  computes from that secret (the genesis final MAC) for any message it chooses.
- `merkur_record.spthy` covers the record layer of a terminal session in both directions: the
  key each direction seals under, the counter of each lane, the whole and the short datagram
  form (whose first byte, `0x80 | counter & 0x7f`, is the associated data), the replay set both
  forms share, the reference a short datagram names, and the statement of what the other end
  opened that the reference rests on. Daemon to browser the short lane is lane 2, browser to
  daemon lane 4. What 7 bits and the window bound is argued in arithmetic (see "How the record
  theory joins the others").
- `merkur_box_link.spthy` covers linking a daemon: for a hosted box, the browser's request to
  each certified box host and the host's sealed link code; for a machine of the user's own, the
  code the user carries from it; for both, the link claim and approval that bind the daemon to
  the user's root. Box-host authorities rotate, and the hosts' link keys also answer connector
  channels.
- `merkur_connector_channel.spthy` covers the channel a browser and a box host share for one
  connector job (an AI provider sign-in or renewal): the request to the certified host key, the
  host nonce, a key per direction, and the counter each direction seals under.
- `merkur_secret_delivery.spthy` covers delivering a box's environment and connections to its
  daemon: the delivery key the daemon's identity announces, the boxes on the account's sealed
  secrets index, the browser's seal under the daemon's challenge and its delegate's signature
  over the epoch, the daemon's checks, revocation, the challenge it replaces at every apply and
  the epoch it holds.

The last three stand apart from the first three and from each other: they share no state.
`merkur_secret_delivery.spthy` abstracts linking to a rule that binds a daemon, whose premise
`merkur_box_link.spthy` proves.

The prose these theories check is in [docs/security.md](../../docs/security.md): Trust
Boundaries, Browser Delegations, Session Establishment, Carrier Rebind, Linking A Daemon, Secret
Profiles, Connections. The
code each theory follows is listed under its name in `THEORIES` in `scripts/tamarin.ts`: every
file its abstractions cite and every file holding a message, derivation, MAC or receiver check it
states, in `packages/merkur-e2e`, `packages/merkur-authorization`, `packages/merkur-client`,
`packages/merkur-codec`, the
dataplane's `lib.rs`, `auth.rs`, `connection.rs`, session flows and identity tool, `docs/session-wire-spec.md`,
and the browser's and daemon's link, connector and delivery code.

## Keeping the theories in step

`proofs.json` records, for each theory, the SHA-256 of the bytes Tamarin proved, every lemma with
its quantifier, proof model and verdict, and the SHA-256 of the code that theory follows, with
its basis: a proof run, or the reason a confirmation gave. `bun run check:tamarin` runs in
pre-commit (on what is staged) and in CI, and refuses a commit when:

- a theory differs from the one proved, or a lemma has no verified proof;
- the code a theory follows changed since that theory was last proved or confirmed;
- a theory is malformed for the gate: an `EXEC_MIN` marker not directly above an exists-trace
  lemma, an `#ifdef EXEC_MIN` branch that adds anything, another preprocessor flag, an
  `#include`, or a `.spthy` file `THEORIES` does not name;
- the README cites code no theory follows, or its verdict cells disagree with the record.

A change to followed code ends in one of two commands, run on what is staged, in the same
commit:

- `bun run tamarin:prove [theory...]`, after bringing the theory in step. It proves every lemma
  of the changed theories with the pinned Tamarin 1.12.0 and Maude 3.5.1, on a private copy of
  the staged bytes. A lemma counts as proved only when Tamarin reports every wellformedness check
  successful, lists exactly the theory's lemmas with their quantifiers, and verifies it. A lemma
  whose proof the theory stores is checked as it stands, without a search. The record and the
  verdict cells are written only if every lemma verified.
- `bun run tamarin:confirm "<why>"`, when the change leaves the modelled protocol as it was (a
  refactor, a log line, a test). The record keeps the reason. The theories must still match
  their proofs. Proving an unchanged theory again does not stand in for this.

Every followed file, `tools/tamarin`, `scripts/tamarin.ts` and its workflow are security-review
paths, so the reviewer of a code change sees the code and judges the model change or the
confirmation with it. The `Tamarin` workflow (`.github/workflows/tamarin.yml`) proves every
lemma again (`bun run tamarin:verify`, in shares balanced by recorded time) unless a full proof
already passed for the same gate, workflow, theories and proofs. No push cancels a running
proof, and the cache entry that marks the content proved is written only after the shares'
reports together name exactly the record's lemmas.

## Running by hand

The machine is shared: give Tamarin a few cores and a heap cap, and prove each lemma on its own.

```sh
cd tools/tamarin
# well-formedness only
tamarin-prover merkur_session.spthy --derivcheck-timeout=0
tamarin-prover merkur_rebind.spthy --derivcheck-timeout=0
# one all-traces lemma
tamarin-prover merkur_session.spthy --prove=<lemma> --derivcheck-timeout=0 +RTS -N3 -M8G -RTS
tamarin-prover merkur_rebind.spthy --prove=<lemma> --derivcheck-timeout=0 +RTS -N3 -M8G -RTS
# an exists-trace lemma marked EXEC_MIN in the tables
tamarin-prover <theory> -D=EXEC_MIN --prove=<lemma> --derivcheck-timeout=0 +RTS -N3 -M8G -RTS
# inspect a proof
tamarin-prover interactive . +RTS -N3 -M8G -RTS
```

`--derivcheck-timeout=0` skips the derivation check, which flags the deliberate pattern match on
a chaining secret's `h(<'hrs', ...>)` shape (see the abstractions).

`EXEC_MIN` only removes rules: in the session theory the lineage installation before the final
and the lineage reveal; in the rebind theory the reveal, break, abandon, cancel,
idle-reconcile and genesis-MAC rules. Removing rules removes traces and never adds one, so a
trace an `exists-trace` lemma finds there is a trace of the full theory. Every all-traces lemma
is proved on the full theory.

## How the proofs are built

Tamarin's default search does not terminate on most of these lemmas. Four things make it:

- **Reused helper lemmas.** A lemma marked `[reuse]` is a proved fact every later lemma may use.
  The key-custody lemmas (`key_*`) say a key is known only after the rule that leaks it fired;
  the authentication lemmas (`daemon_authentication`, `browser_authorization_*`,
  `agreement_browser_injective`, `secrecy_daemon_psk`) settle who sent what; the handoff and
  chain lemmas carry secrecy from one generation to the next.
- **One injective state fact per lineage end** (rebind theory). Each end's lineage is a single
  `BSt` or `DSt` fact keyed by the fresh lineage name, which Tamarin recognises as injective (at
  most one live instance). Generations are natural numbers. Every rule that consumes a state
  records its generation and secret (`BUse`, `DUse`); every rule that creates one records it
  (`Lineage`, `DLineage`, `SecretOf`). From these, `*_created_order` proves a state created at
  generation n is never used below n, which gives commit uniqueness in four steps.
- **Induction over what the adversary derives.** `chain_secret` is stated with `KU`, the
  adversary deriving a term, not `K`, an adversary send. Tamarin's induction hypothesis only
  matches the facts its search produces, and those are `KU`: a successor secret's derivation
  contains the previous generation's secret, whose `KU` fact the hypothesis then closes.
  `secret_owner` says a secret belongs to one lineage, so a revealed secret of another lineage
  never stands in.
- **Tactics.** Each theory defines goal rankings (`tactic:` blocks, named in each lemma's
  `heuristic`), with a comment saying what each settles first. In the rebind theory they
  resolve pending-attempt states, which have one producer each, and never unroll an idle
  state's loop; they settle the MAC a conclusion rests on before anything else. The
  direct-carrier and join lemmas use `held`, which resolves the persistent records those rules
  read before the MAC and its chaining secret. In the session
  theory, `genesis` splits the authentication cases first and then walks the traffic key's
  derivation down to the KEM secret and the Diffie-Hellman term.
- **A stored proof.** `exec_two_rebinds` carries its proof after its formula, one step per line.
  The search that finds this trace takes a different path from run to run, finding it in minutes
  on one run and not within hours on another, so Tamarin checks the stored steps instead and
  the verdict is the same every time. A theory change that renames a goal or case it walks
  through breaks the replay and `tamarin:prove` fails. To regenerate it, delete the stored steps,
  run `tamarin-prover merkur_rebind.spthy -D=EXEC_MIN --prove=exec_two_rebinds` until one run
  finds the trace, and paste that run's proof back after the formula, one step per line.

The box-link theory proves most of its safety lemmas under the default search. The binding and
daemon lemmas reuse helpers stated with `KU` (`host_link_secret`, `local_link_secret`,
`approval_origin`): a commitment or approval MAC the adversary builds needs `KU` of the link
secret, which a `K` exception never closes. Without the first two, `box_binding` does not finish
once machine links or several authorities are in the theory. The daemon's side also uses an
`approval` tactic, which settles the daemon's state and the approval MAC first. The witnesses use the `s` heuristic and allow one authority, one
box, one request and one host link key; without those bounds the search does not end.

The connector-channel and secret-delivery theories loop: each channel direction is a counter in
one state fact, and each daemon's delivery challenge is one state fact it replaces at every
step. Each such fact is keyed by a fresh value its creating rule draws (the browser's channel
by a model-only name `~ch`, the host's by its nonce, the daemon's by its id), so Tamarin treats
it as injective, and every rule that consumes it records what it held (`BrowserUse`, `HostUse`,
`HeldUse`). Order lemmas proved by induction under a `later_use` tactic, which solves the later
step's state first, turn the loop into facts the once-only and rollback lemmas reuse. In the
secret-delivery theory `challenge_drawn` is hidden from the two helpers after it, and the
challenge helpers from `exec_two_deliveries` and `delivery_authenticity`: applied to every
step, it asks for an earlier challenge without end. `epoch_floor`, by induction over the steps
that draw a challenge, keeps `challenge_drawn` but an `epoch_chain` tactic leaves the earlier
challenges it names unsolved: the induction hypothesis and the epoch restriction close every
case first. In the connector theory, `*_step_keys`
ties every step to the keys its end derived at setup, and a `channel` tactic keeps the state
loop for last, so secrecy and authenticity reach the keys through those invariants rather than
by unrolling the loop.

The record theory loops in every state it has: a counter per lane at each sender, a set of opened
counters per lane at each receiver (a multiset, `builtins: multiset`, with the replay guard a
restriction that the counter is not in the set the open consumed), and a sender's belief of the
newest counter its peer opened. Each state fact is keyed by the fresh key of its direction and
carries no lane: the lanes are a persistent `!Lanes(k, short lane, other lane)` that only
`Session` makes, so a lane resolves in one step and two lanes of one key never meet in a loop.
Every seal and open also reads `!Key(k)`, which only `Session` makes, so a goal on the key
reaches `KeyMade` at once and `key_secret`, stated with `KU`, closes it. Order lemmas proved by
induction (`send_order`; `opened_kept`, under the `later_use` tactic; `belief_formed`, under
`belief`, which solves the belief state first) turn the loops into facts the once-only, nonce and
reference lemmas reuse. The authenticity, secrecy and reference lemmas use `wire`, which solves
the key and lane premises first and the state loops last. `reference_agreement` hides the order
helpers and the belief helpers and reasons through `named_after_open`, which reuses them; with
the order helpers in view the multiset case splits do not end. The two witnesses fix every
opening of their trace in the formula; without that the search unrolls a receiver's set without
end.

## Lemmas and verdicts

"Verified (n steps)" is Tamarin's proof, each lemma proved alone. `tamarin:prove` writes the last
three cells of every row from `proofs.json`; the rest is prose. Time is wall-clock on the machine
that last proved it, with several lemmas proving at once.

### Session theory: `merkur_session.spthy`

The task item column refers to the properties the models were built to check: 1 executability,
2 secrecy, 3 injective agreement, 4 daemon authentication, 5 browser authorization, 6 rebind
replay and agreement, 7 forward secrecy, 8 key-compromise impersonation.

| Lemma | Item | Statement | Kind | Verdict | Time |
| --- | --- | --- | --- | --- | --- |
| `key_root` | 0 | Helper: the root key is known only after `Root_Reveal`. | all-traces | verified (3 steps) | 7 s |
| `key_delegate` | 0 | Helper: a delegate key is known only after its `Delegate_Reveal`. | all-traces | verified (4 steps) | 7 s |
| `key_identity` | 0 | Helper: a daemon identity key is known only after its `Identity_Reveal`. | all-traces | verified (4 steps) | 7 s |
| `key_server` | 0 | Helper: the capability key is known only after `Server_Compromise`. | all-traces | verified (3 steps) | 7 s |
| `key_kem` | 0 | Helper: an ML-KEM decapsulation key is known only after `KEM_Break`. | all-traces | verified (4 steps) | 7 s |
| `key_dh` | 0 | Helper: an X25519 secret is known only after `DH_Break`. | all-traces | verified (21 steps) | 9 s |
| `exec_genesis` | 1 | An honest genesis completes on both ends (one root, daemon, delegation, browser), with nothing compromised. | exists-trace, `EXEC_MIN` | verified (27 steps) | 325 s |
| `exec_genesis_server_compromised` | 1 | The same after the server capability key leaked. | exists-trace, `EXEC_MIN` | verified (28 steps) | 853 s |
| `exec_kci` | 1, 8 | The same after the browser's own delegate key and the server key leaked. | exists-trace, `EXEC_MIN` | verified (29 steps) | 323 s |
| `secrecy_browser_key` | 2 | The browser's traffic key is secret unless the daemon identity or root key leaked or both primitive families broke. No server exception. | all-traces | verified (166 steps) | 73 s |
| `secrecy_daemon_psk` | 2 | The daemon's Noise PSK is secret unless the delegate or root key leaked or ML-KEM broke. | all-traces | verified (456 steps) | 127 s |
| `agreement_browser_injective` | 3 | A completing browser agrees with a daemon run on session, user, delegation, daemon, browser node, full response transcript, PSK and chaining secret, and no other browser run completes on that transcript. | all-traces | verified (52 steps) | 11 s |
| `daemon_authentication` | 4 | A browser completing with D implies D's identity ran the responder for that exact transcript, even with the server and the browser's own delegate compromised. | all-traces | verified (5 steps) | 7 s |
| `browser_authorization_root` | 5 | A daemon accepting a request implies the root certified that delegate key under that delegation id, and no tombstone for it reached the daemon first. | all-traces | verified (374 steps) | 62 s |
| `browser_authorization_delegate` | 5 | ... and the holder of that delegation signed this exact request (session, browser node, nonce, KEM key, Noise message 1). | all-traces | verified (266 steps) | 60 s |
| `daemon_prk_secret` | 2 | Helper: the daemon's genesis KDF key is secret unless its delegate or root leaked before it answered or ML-KEM broke. | all-traces | verified (39 steps) | 12 s |
| `daemon_ck2_secret` | 2 | Helper: the daemon's Diffie-Hellman checkpoint is secret unless its delegate or root leaked before it answered or X25519 broke. | all-traces | verified (70 steps) | 19 s |
| `revocation_authenticity` | 5 | A tombstone the daemon applies was signed by a delegate of the same root. | all-traces | verified (17 steps) | 8 s |
| `handoff_secret_browser` | 2, 6 | The browser's genesis chaining secret is known only after a chaining secret of that lineage was revealed, or the daemon identity or root key leaked, or both families broke. | all-traces | verified (499 steps) | 214 s |
| `handoff_secret_daemon` | 2, 6 | The daemon's genesis chaining secret, also when installed before the final, under the delegate or root key instead. | all-traces | verified (388 steps) | 59 s |
| `daemon_noise_secret` | 2 | Helper: the daemon's Noise chaining key after message 3 is secret unless its delegate or root leaked before the commit or both families broke. | all-traces | verified (194 steps) | 25 s |
| `agreement_daemon_injective` | 3 | A committing daemon agrees with a browser run on the same values and traffic key, and no other daemon commit has that key, even with the lineage's chaining secret revealed. | all-traces | verified (44 steps) | 11 s |
| `forward_secrecy_genesis` | 7 | The browser's traffic key stays secret when the identity, root, delegate and server keys leak after completion. | all-traces | verified (575 steps) | 235 s |
| `forward_secrecy_genesis_daemon` | 7 | The daemon's traffic key stays secret when the delegate, root, identity and server keys leak after completion. | all-traces | verified (164 steps) | 21 s |
| `secrecy_daemon_key` | 2 | The daemon's traffic key is secret unless the delegate or root key leaked or both families broke. | all-traces | verified (12 steps) | 6 s |
| `pq_secrecy_genesis` | 2 | With every X25519 secret leaked, ML-KEM alone keeps the browser's traffic key. | all-traces | verified (126 steps) | 36 s |
| `pq_secrecy_browser_psk` | 2 | With every X25519 secret leaked, the browser's PSK stays secret unless the identity or root key leaked or ML-KEM broke. | all-traces | verified (37 steps) | 13 s |
| `forward_secrecy_browser_psk` | 7 | The browser's PSK stays secret when the identity and root keys leak after completion (ML-KEM unbroken). | all-traces | verified (62 steps) | 20 s |
| `classical_secrecy_genesis` | 2 | With every ML-KEM key leaked, X25519 alone keeps the browser's traffic key. | all-traces | verified (297 steps) | 120 s |
| `kci_delegate_compromise` | 8 | With the browser's own delegate key and the server key leaked before the session, the adversary can neither impersonate D to that browser nor learn its key. | all-traces | verified (433 steps) | 153 s |

What the session theory establishes:

- **Genesis is reachable**, also after the server key leaked, and also after the browser's own
  delegate key leaked.
- **A compromised server cannot read or steer a session.** No secrecy lemma names the server:
  the capability key, the control-link offers and every issuance reply are adversarial.
- **Secrecy and forward secrecy on both ends.** Each traffic key, and each PSK, stays secret
  unless its peer's long-term keys leaked before the session completed or both primitive
  families broke. Long-term keys leaking afterwards expose nothing.
- **The hybrid holds.** With every X25519 secret leaked, ML-KEM alone keeps the browser's
  traffic key and PSK; with every ML-KEM key leaked, X25519 alone keeps the traffic key.
- **Authentication and agreement in both directions**, injective, with the daemon
  authenticated by its identity key and the root binding alone, and the browser by the root
  and its delegate alone, whatever the server sent.
- **Key-compromise impersonation.** With the browser's own delegate key and the server key
  leaked, the adversary can neither impersonate the daemon to that browser nor learn its key.
- **The handoff.** Each end's genesis chaining secret is known only after a chaining secret of
  that lineage was revealed, or that end's genesis peer keys leaked, or both families broke.

### Rebind theory: `merkur_rebind.spthy`

| Lemma | Item | Statement | Kind | Verdict | Time |
| --- | --- | --- | --- | --- | --- |
| `key_kem` | - | Helper: an ML-KEM decapsulation key is known only after `KEM_Break`. | all-traces | verified (4 steps) | 4 s |
| `key_dh` | - | Helper: an X25519 secret is known only after `DH_Break`. | all-traces | verified (13 steps) | 4 s |
| `d_order` | - | Helper: the daemon's state uses are ordered and the generation never goes down. | all-traces | verified (61 steps) | 4 s |
| `b_order` | - | Helper: the same for the browser. | all-traces | verified (61 steps) | 4 s |
| `d_created_order` | - | Helper: a daemon state created at generation n is never used below n. | all-traces | verified (143 steps) | 6 s |
| `b_created_order` | - | Helper: the same for the browser. | all-traces | verified (110 steps) | 6 s |
| `d_use_created` | - | Helper: every secret a daemon state holds was created (by `Setup` or a commit) before it is used. | all-traces | verified (31 steps) | 4 s |
| `b_use_created` | - | Helper: the same for the browser (by `Setup` or a publication). | all-traces | verified (20 steps) | 4 s |
| `exec_answer` | 1 | The daemon answers a MAC-valid request at generation one. | exists-trace | verified (16 steps) | 4 s |
| `exec_accept` | 1 | The browser accepts that answer: MAC, decapsulation, successor derivation. | exists-trace | verified (28 steps) | 6 s |
| `exec_commit` | 1 | The daemon commits that successor on the browser's final. | exists-trace | verified (42 steps) | 16 s |
| `exec_rebind` | 1 | A full rebind: the daemon commits, acknowledges the reconciliation query, and the browser publishes generation two. | exists-trace | verified (62 steps) | 30 s |
| `exec_second_answer` | 1 | After a full rebind, the daemon accepts a request MACed under the successor secret at generation two. | exists-trace | verified (93 steps) | 75 s |
| `exec_two_rebinds` | 1 | Two consecutive full rebinds, each with its reconciliation query and answer. | exists-trace, `EXEC_MIN`, stored proof | verified (407 steps) | 218 s |
| `secret_owner` | - | Helper: a chaining secret is recorded under one lineage only. | all-traces | verified (18 steps) | 4 s |
| `chain_secret` | 2, 7 | Every chaining secret either end ever holds is derived by the adversary only after a chaining secret of that lineage was revealed, or both primitive families broke (induction over generations). | all-traces | verified (703 steps) | 58 s |
| `chain_secret_daemon` | 2, 7 | Every chaining secret the daemon creates is known only after an earlier reveal of that lineage, or both families broke. | all-traces | verified (16 steps) | 4 s |
| `chain_secret_browser` | 2, 7 | The same for every chaining secret the browser creates. | all-traces | verified (16 steps) | 4 s |
| `commit_unique_daemon` | 6 | The daemon commits each generation of a lineage at most once: no request, final or reconciliation replay yields a second commit. | all-traces | verified (4 steps) | 4 s |
| `commit_unique_browser` | 6 | The browser publishes each generation of a lineage at most once. | all-traces | verified (4 steps) | 4 s |
| `agreement_daemon` | 6 | A daemon commit at generation n implies the browser ran exactly that attempt (lineage, generation, attempt digest) and derived that key. | all-traces | verified (21 steps) | 4 s |
| `agreement_browser` | 6 | A browser publication of generation n+1 implies the daemon committed exactly that attempt and key at n and acknowledged that exact query. | all-traces | verified (45 steps) | 4 s |
| `agreement_cancel` | 6 | A browser abandons a tentative successor only on the daemon's own incumbent answer for that exact attempt. | all-traces | verified (25 steps) | 4 s |
| `exec_join` | 1 | An honest join selects its edge candidate and the browser hears so. | exists-trace | verified (10 steps) | 4 s |
| `exec_direct_bind` | 1 | A rebind whose browser proved a challenged direct connection behind its final binds that connection once the daemon commits. | exists-trace | verified (56 steps) | 18 s |
| `exec_ordinary_bind` | 1 | The ordinary upgrade at genesis binds the browser's own dial. | exists-trace | verified (13 steps) | 4 s |
| `exec_join_committed` | 1 | After a rebind the browser committed, its join at the committed generation selects the edge candidate and the browser hears so. | exists-trace | verified (90 steps) | 80 s |
| `direct_binding` | 6 | The daemon binds a direct connection only to a dial of the browser's, on the browser's proof for that exact connection at the generation the daemon committed, under that generation's upgrade secret. | all-traces | verified (30 steps) | 4 s |
| `direct_bind_once` | 6 | A challenge binds at most one connection once: the daemon consumes it. | all-traces | verified (12 steps) | 4 s |
| `join_selection` | 6 | The daemon selects an edge candidate only for a join the browser made for that candidate's routing nonce at that generation. | all-traces | verified (27 steps) | 4 s |
| `join_agreement` | 6 | The browser takes a joined candidate as signaling only after the daemon selected exactly that candidate at that generation. | all-traces | verified (27 steps) | 4 s |
| `rebind_key_secrecy` | 2 | A published rebind generation's traffic key is secret. | all-traces | verified (25 steps) | 4 s |
| `forward_secrecy` | 7 | Any chaining secret of the lineage leaking after the browser derived a generation's key does not expose that key. | all-traces | verified (98 steps) | 30 s |

What the rebind theory establishes, for every generation:

- **Chain secrecy.** Every chaining secret either end holds is known only after some chaining
  secret of that lineage was revealed earlier, or both primitive families broke.
- **Replay.** The daemon commits, and the browser publishes, each generation of a lineage at
  most once, so no request, final or reconciliation replay yields a second commit.
- **Agreement.** A daemon commit means the browser ran exactly that attempt and derived that
  key; a browser publication means the daemon committed exactly that attempt and key and
  acknowledged that exact query; a browser cancels a tentative successor only on the daemon's
  own answer for that attempt.
- **Direct carrier and join.** A direct connection is bound only if the browser dialed it, and
  only by the browser's proof for that exact connection under the committed generation's upgrade
  secret, behind a rebind or in the ordinary upgrade; an
  edge candidate is selected only by the browser's join for its own routing nonce, and the
  browser believes the selection only on the daemon's answer.
- **Key secrecy and forward secrecy.** A rebind generation's traffic key is secret, and stays
  secret when any chaining secret of the lineage leaks after the browser derived it.
- **Reachability.** A full rebind, the next generation's request, and two consecutive full
  rebinds are reachable.

### How the two theories compose

The rebind theory's `Setup` stands for a completed genesis: one lineage, one browser state and
one daemon state holding the same genesis secret, which only `Lineage_Reveal` exposes. The
session theory proves the parts of that premise that can fail. `handoff_secret_browser` and
`handoff_secret_daemon` prove the secret leaks only through a reveal, the end's genesis
peer-key leak, or both families breaking. `agreement_browser_injective`, `daemon_authentication`
and `browser_authorization_delegate` prove both ends hold the same response and so the same
secret and lineage digest. Each genesis state is consumed once, so each end installs one
lineage. Genesis uses the secret for one value, the final MAC; the rebind theory hands the
adversary that MAC for any message 3 (`Genesis_Final_Mac`). The rebind messages use the secret
only under tags genesis never uses (`'rreqmac'`, `'ranswer'`, `'recqmac'`, `'recresp'`, and
`'final'` under a successor secret), so they give the adversary nothing against genesis.

This composition is the one step argued here rather than proved by Tamarin: no single theory
contains both genesis and the rebind. A combined theory (genesis plus the injective rebind
state) makes Tamarin's precomputation alone run past ten minutes, against ten seconds for
genesis alone, because genesis's Diffie-Hellman terms multiply with every rebind state.

### Record theory: `merkur_record.spthy`

Items: 1 executability, 2 secrecy, 3 authenticity (agreement on key, lane, counter, form and
content), 6 order and replay, 7 references. Each exception names the key the statement assumes
intact: k, the direction's key, and for a statement of what the peer opened, back, the opposite
direction's key of the same session.

| Lemma | Item | Statement | Kind | Verdict | Time |
| --- | --- | --- | --- | --- | --- |
| `key_secret` | - | Helper: a direction's key is derived by the adversary only after its `Reveal`. | all-traces | verified (6 steps) | 3 s |
| `send_order` | - | Helper: every seal of a lane uses a higher counter than the seals of that lane before it (induction over the loop). | all-traces | verified (234 steps) | 5 s |
| `opened_kept` | - | Helper: once a receiver opened a counter, the set every later open of that key and lane checks holds it (induction). | all-traces | verified (158 steps) | 6 s |
| `belief_formed` | - | Helper: every belief a sender holds was formed from a statement it heard before (induction). | all-traces | verified (50 steps) | 4 s |
| `authenticity` | 3 | A receiver opens content m under counter n of a lane only if the peer sealed exactly m under exactly n, in the same form, on the same lane, under the same key: no datagram of one direction, lane, form or session opens as one of another. | all-traces | verified (43 steps) | 3 s |
| `opened_once` | 6 | A receiver opens each counter of a key and lane at most once, whichever form each copy takes and whether or not the key leaked. | all-traces | verified (190 steps) | 4 s |
| `nonce_unique` | 6 | A key never seals twice under one lane and counter, whatever the forms and plaintexts. | all-traces | verified (330 steps) | 5 s |
| `forms_distinct` | 3 | What opens at a counter has the form and the content of every seal at that counter: a short datagram never opens as a whole one, nor a whole one as short. | all-traces | verified (392 steps) | 7 s |
| `secrecy` | 2 | Every body either end seals stays secret unless its direction's key leaked. | all-traces | verified (75 steps) | 8 s |
| `belief_sound` | 7 | A sender believes the receiver opened counter r of its short lane only after the receiver did, unless back leaked: the newest counter it holds as opened never exceeds what the receiver opened. | all-traces | verified (832 steps) | 18 s |
| `named_after_open` | 7 | Helper: every counter a sender names as reference was opened by the receiver on its direction's short lane before it was named, unless back leaked. | all-traces | verified (20 steps) | 2 s |
| `reference_agreement` | 7 | A reference the receiver resolves names what the sender sealed at that counter of that lane, the sender named it in that datagram, and the receiver had opened that content before the sender named it, unless k or back leaked. | all-traces | verified (780 steps) | 20 s |
| `exec_reference` | 1 | Daemon to browser: a whole datagram, the browser's whole datagram on lane 4 stating it opened it, and a short datagram that names it, resolved. | exists-trace, `EXEC_MIN` | verified (25 steps) | 10 s |
| `exec_both_directions` | 1 | The same, and the daemon's short datagram states it opened the browser's, whose next datagram on lane 4 is short and names it, resolved. | exists-trace, `EXEC_MIN` | verified (31 steps) | 84 s |

What the record theory establishes, for both directions of every session, against every network
path and with the keys of any other direction revealed:

- **A datagram opens only as it was sealed.** Under its exact counter, lane, form and key, so a
  short datagram of one direction or lane is never accepted on the other, a whole datagram never
  reads as a short one nor the reverse, and a rewritten channel byte or first byte fails.
- **Once.** Each counter of a lane opens at most once across both forms, and no two seals of a key
  share a lane and counter.
- **Secrecy.** What either end seals stays secret while its direction's key does.
- **References.** A sender's belief of what the receiver opened never runs ahead of it, and a
  reference the receiver resolves reads against exactly the content the sender sealed at that
  counter, which the receiver had opened before it was named.
- **Reachability.** A whole datagram, its statement, and a short datagram naming it resolve in
  each direction.

### How the record theory joins the others

**The 7 bits and the window.** Tamarin does no arithmetic on the counter, so the record theory
lets a short datagram open under any counter not yet opened. What remains is that the receiver,
trying only the candidates `short_candidates` gives, always tries the counter an honest datagram
was sealed under. Let H be the newest counter the receiver opened on that lane, A the newest the
sender knows it opened, and c the datagram's counter.

- *Sender.* `short_datagram_holds` seals short only when c < (A + 1, or 0 with no A) + 96, so
  c ≤ A + 96, or c ≤ 95 with no A.
- *What A can be.* `belief_sound` proves the receiver opened A before the sender believed it.
  The receiver's newest only grows (`ReplayWindow::advance`), so H ≥ A whenever the datagram
  arrives, and H exists. With no A the receiver may have opened nothing or anything.
- *Receiver.* The candidates are the counters congruent to c mod 128 from H + 96 down to
  max(0, H − 1023) (with nothing opened, from 95 down to 0), newest first, skipping counters
  already opened and those past the 40-bit limit. H + 96 ≥ A + 96 ≥ c, and c ≥ H − 1023 is the
  window's own bound, which a whole datagram meets too, so c is a candidate; it was sealed once
  and not opened, so it is not skipped. With no A, c ≤ 95 ≤ H + 96, and with nothing opened c is
  the one candidate below 96.
- *How many.* The range H − 1023 to H + 96 holds 1120 counters, 8 × 128 + 96, so each residue has
  at most nine. c is the first one tried when c ≥ H − 31, that is when it arrived in order or
  fewer than 32 behind.
- *What the 96 buys.* A sender allowed 97 ahead seals counters above H + 96 with no newer
  statement, and the receiver never tries them: the datagram fails as a forgery would.

`every_counter_the_seven_bits_can_name_is_tried` (`packages/merkur-e2e/src/lib.rs`) checks this
against the functions themselves: for nothing opened, every H below three windows and every H in the
last 1,024 below the 40-bit limit, and every 7 bits, the candidates are exactly the counters those
bits name in the range above, at most nine, and the sender's rule admits none past it. From
H = 1023 on they only move with H, which carries the result to every H. Each candidate tried is one
Poly1305 verification, so a forged short datagram passes with at most nine times the per-attempt
bound for its length, about 8·⌈L/16⌉ / 2^106 for L bytes.

**With the session and rebind theories.** The record theory's `Session` stands for a Noise
transport either one installs: genesis (`merkur_session.spthy`, `secrecy_browser_key`,
`secrecy_daemon_key` and the forward-secrecy lemmas) or a committed rebind generation
(`merkur_rebind.spthy`, `rebind_key_secrecy`, `forward_secrecy`). Those prove each traffic key
secret unless the named long-term keys leaked; here a key's `Reveal` is that leak, and every
record lemma is stated for a direction whose key it has not revealed. The record keys are used
only for records, so the record layer gives the adversary nothing against the handshakes. Two
points rest on the code rather than a proof: the two directions' keys are the Noise split's two
outputs, independent and fresh per installed transport, and every counter, set and belief
starts over with it (`NoiseTransport::new`; `install_noise` in
`apps/daemon/dataplane/src/connection.rs`; the client's `Established` state). As between the
session and rebind theories, no single theory contains the handshake and the record layer.

### Box-link theory: `merkur_box_link.spthy`

Items as in the session table: 1 executability, 2 secrecy, 4 authentication of the daemon, 5
authorization by the user's root. Each exception names what the statement assumes intact for a
request to host H under link key ek: the authority the browser's build pins, H's link key ek,
and ML-KEM; for a machine of the user's own, that machine. "Leaked" below means the key reached
the adversary; "broke" means ML-KEM itself fell.

| Lemma | Item | Statement | Kind | Verdict | Time |
| --- | --- | --- | --- | --- | --- |
| `key_root` | - | Helper: a user root key is known only after `Root_Reveal`. | all-traces | verified (3 steps) | 2 s |
| `key_authority` | - | Helper: a box-host authority key is known only after its `Authority_Reveal`. | all-traces | verified (3 steps) | 3 s |
| `key_link` | - | Helper: a host link key is known only after that key leaked or ML-KEM broke. | all-traces | verified (4 steps) | 4 s |
| `request_certified` | 2, 4 | A browser encapsulates only to a link key the authority its build pins certified for that host and origin, unless that authority leaked: once the authority rotates, a key it did not certify again (a revoked host, a leaked key) is never used by a build that pins the new authority. | all-traces | verified (7 steps) | 6 s |
| `exec_box_link` | 1 | An honest box link: the browser binds the daemon the host started for its request, and that daemon completes. | exists-trace | verified (20 steps) | 81 s |
| `exec_replayed_request` | 1 | The server replays one request to its host, which seals a second code, and the browser opens one of them. | exists-trace | verified (12 steps) | 8 s |
| `exec_compromised_host_binds` | 1 | With a host's link key leaked, the browser binds a daemon that host never started: the host exception is not vacuous. | exists-trace | verified (14 steps) | 7 s |
| `code_secrecy` | 2 | The link code a browser opens is unknown to the adversary unless the authority its build pins or the host's link key the browser encapsulated to leaked, or ML-KEM broke. | all-traces | verified (33 steps) | 19 s |
| `seal_key_unique` | 2 | No two seals share a key, a replayed request's included, so no two codes share a key and AEAD nonce. It follows from the fresh host nonce alone, so it states that assumption's consequence. | all-traces | verified (2 steps) | 0 s |
| `code_authenticity` | 4 | The code a browser opens is one its host sealed for exactly that request, box and origin, under the key the browser encapsulated to. | all-traces | verified (20 steps) | 13 s |
| `box_binding` | 4, 5 | The user's root binds only the identity key of the daemon the host started for that browser's request, box and origin: the server cannot answer the claim with a daemon key of its own. | all-traces | verified (22 steps) | 2 s |
| `daemon_completion` | 5 | A daemon, of a box or a machine, completes under an honest user's root only on that user's browser binding exactly that daemon and identity key. | all-traces | verified (16 steps) | 9 s |
| `host_link_secret` | - | Helper: the link secret of a box started for an honest browser's request is never derived by the adversary unless that host's link key leaked or ML-KEM broke. | all-traces | verified (59 steps) | 10 s |
| `approval_origin` | - | Helper: a daemon accepts an approval only as a browser made it under the same link secret, user and root, or once the adversary derived that secret. | all-traces | verified (9 steps) | 7 s |
| `daemon_root_agreement` | 4, 5 | A box's daemon started for an honest browser's request completes only under that browser's user and that user's own root key, unless the host's link key leaked or ML-KEM broke: the server cannot have it pin a root of its choosing. | all-traces | verified (137 steps) | 9 s |
| `exec_local_link` | 1 | An honest link of a machine: the user's browser binds the daemon that showed the code, and that daemon completes. | exists-trace | verified (17 steps) | 10 s |
| `local_link_secret` | - | Helper: a machine's link secret is never derived by the adversary unless that machine leaked it. | all-traces | verified (4 steps) | 6 s |
| `local_binding` | 4, 5 | The user's root binds only the identity key of the daemon that showed the code the user carried: the server can answer the claim neither with a daemon key of its own nor with another daemon's claim, a box's included. | all-traces | verified (8 steps) | 5 s |
| `local_root_agreement` | 4, 5 | A machine's daemon completes only under the user who carried its code and that user's own root key, unless the machine leaked its link secret. | all-traces | verified (118 steps) | 16 s |

What the box-link theory establishes, against a server that controls every message and chooses
which request reaches which host, how often, and for which box and origin, unless the authority
the browser pins or the host's link key leaked or ML-KEM broke:

- **The code stays with the browser and the host.** Of everyone but the host, only the browser
  that made the request learns the code. Every seal has a key of its own; that one holds
  unconditionally, given a fresh host nonce.
- **The binding names the host's daemon.** The browser's root binds only the identity key of the
  daemon the certified host started for that request, so the server cannot have its own daemon
  bound. A compromised host can, which `exec_compromised_host_binds` shows is reachable.
- **The daemon pins its requester's root.** A box's daemon started for a browser's request
  completes only under that browser's user and root key, and only on that user's binding of it.
  The second half needs only the root key intact.
- **A machine of the user's own links the same way**, with the out-of-band code standing in for
  the host's seal: the root binds only the daemon that showed the code, and that daemon pins
  only the root of the user who carried it, unless the machine itself leaked its link secret.
  Box and machine claims share one approval format and run side by side, and neither can be
  passed off as the other.
- **Rotation revokes, for builds that pin the new authority.** A build encapsulates only to keys
  its pinned authority certified, so in a build pinning the rotated authority a revoked host or a
  leaked key it did not certify again is never used, whatever the old authority signed. Which
  build a browser runs is outside the model: the server serves the app. The connector channel's use of the same host keys
  (`Host_Connector`) leaves every lemma standing.

The session theory assumes linking installs the right root key and binding. This theory proves it
from both ends, for a hosted box and for a machine of the user's own.

### Connector-channel theory: `merkur_connector_channel.spthy`

Items: 1 executability, 2 secrecy, 4 authentication of the other end, 6 order and replay. Each
exception names what the statement assumes intact for a job's request c to host H under link
key ek: the authority the browser's build pins, H's link key ek (H itself, which runs the job's
container), and ML-KEM.

| Lemma | Item | Statement | Kind | Verdict | Time |
| --- | --- | --- | --- | --- | --- |
| `key_authority` | - | Helper: a box-host authority key is known only after its `Authority_Reveal`. | all-traces | verified (3 steps) | 1 s |
| `key_link` | - | Helper: a host link key is known only after that key leaked or ML-KEM broke. | all-traces | verified (4 steps) | 1 s |
| `request_certified` | - | Helper: a browser encapsulates only to a link key its pinned authority certified for that host and its origin, unless that authority leaked. | all-traces | verified (6 steps) | 1 s |
| `request_secret` | - | Helper: the shared secret of a browser's request stays secret. | all-traces | verified (10 steps) | 1 s |
| `browser_step_keys` | - | Helper: every step of the browser's channel runs under the keys it derived when it bound the host nonce (induction over the loop). | all-traces | verified (13 steps) | 1 s |
| `host_step_keys` | - | Helper: the same for the host, under the keys it derived when it accepted. | all-traces | verified (13 steps) | 1 s |
| `browser_keys_secret` | - | Helper: both keys of a browser's channel stay secret. | all-traces | verified (22 steps) | 2 s |
| `host_keys_secret` | - | Helper: both keys of a channel the host accepted for an honest browser's request stay secret. | all-traces | verified (24 steps) | 2 s |
| `exec_job` | 1 | A whole job: the browser sends, the host opens, the host answers, the browser opens the answer. | exists-trace | verified (28 steps) | 10 s |
| `exec_replayed_accept` | 1 | The server replays one request to its host, which accepts it twice, each a channel of its own. | exists-trace | verified (14 steps) | 3 s |
| `browser_message_secrecy` | 2 | What the browser sends (the pasted code, a refresh token) stays secret. | all-traces | verified (23 steps) | 3 s |
| `host_message_secrecy` | 2 | What the host sends in a channel an honest browser opened (the sign-in link, the credential) stays secret. | all-traces | verified (17 steps) | 2 s |
| `channel_key_unique` | 2 | Every accept derives keys of its own, a replayed ciphertext's included, so no two channels share a key and counter nonce. | all-traces | verified (16 steps) | 1 s |
| `host_message_authenticity` | 4, 6 | The browser opens, at counter i, only the message the host it encapsulated to sent at counter i of the channel for this job's names, this ciphertext and this host nonce. | all-traces | verified (23 steps) | 3 s |
| `browser_message_authenticity` | 4, 6 | The host opens, at counter i, only the message the browser that made the ciphertext sent at counter i, for these names and this host nonce. | all-traces | verified (18 steps) | 3 s |
| `browser_after_open` | - | Helper: once the browser opened a counter, every later step of its channel expects a higher one (induction). | all-traces | verified (46 steps) | 5 s |
| `host_after_open` | - | Helper: the same for the host. | all-traces | verified (75 steps) | 6 s |
| `browser_receives_once` | 6 | The browser opens each counter of a channel at most once. | all-traces | verified (4 steps) | 1 s |
| `host_receives_once` | 6 | The host opens each counter of a channel at most once. | all-traces | verified (4 steps) | 1 s |

What the connector-channel theory establishes, against a server that picks the host and the job
id and relays every message, unless the authority the browser pins or the host's link key leaked
or ML-KEM broke:

- **Only the browser and the host read the job.** The pasted code, a refresh token, the sign-in
  link and the credential stay secret, and every accept, a replayed one included, has keys of its
  own.
- **Each end hears only the other, in order.** A message opens only at the counter it was sealed
  at, in the channel for the job's id, host, origin, provider and kind, its ciphertext and host
  nonce; the server can neither forge, reorder, replay nor move a message to another job,
  provider or kind. A replayed message is delivered once at most.

### Secret-delivery theory: `merkur_secret_delivery.spthy`

Items: 1 executability, 2 secrecy, 5 authorization by the user's root, 6 replay.

| Lemma | Item | Statement | Kind | Verdict | Time |
| --- | --- | --- | --- | --- | --- |
| `key_root` | - | Helper: a user root key is known only after `Root_Reveal`. | all-traces | verified (3 steps) | 3 s |
| `key_delegate` | - | Helper: a delegate key is known only after its `Delegate_Reveal`. | all-traces | verified (4 steps) | 3 s |
| `key_identity` | - | Helper: a daemon identity key is known only after its `Identity_Reveal`. | all-traces | verified (3 steps) | 3 s |
| `key_delivery` | - | Helper: a daemon's delivery key is known only after it leaked or ML-KEM broke. | all-traces | verified (4 steps) | 3 s |
| `challenge_drawn` | - | Helper: every challenge a daemon steps from was drawn earlier by that daemon (induction over its state). | all-traces | verified (63 steps) | 5 s |
| `challenge_public_after_drawn` | - | Helper: a challenge is known only after the daemon drew it. | all-traces | verified (32 steps) | 5 s |
| `challenge_after_apply` | - | Helper: the challenge any step after an apply consumes was drawn at or after that apply (induction over the daemon's state). | all-traces | verified (4631 steps) | 268 s |
| `epoch_floor` | - | Helper: every challenge a daemon draws after an apply holds an epoch no older than the applied one, until its record is lost (induction over the steps that draw). | all-traces | verified (50 steps) | 5 s |
| `exec_delivery` | 1 | A browser seals a delivery and the daemon that pins its root applies it. | exists-trace | verified (25 steps) | 179 s |
| `exec_two_deliveries` | 1 | The daemon applies two deliveries in turn, each under the challenge it held, the second at a later epoch. | exists-trace | verified (41 steps) | 208 s |
| `exec_reset_then_delivery` | 1 | A daemon whose record was lost takes a delivery sealed under the challenge it drew afterwards. | exists-trace | verified (26 steps) | 22 s |
| `exec_older_epoch_after_reset` | 6 | The epoch's limit is reachable: a daemon that lost its record takes a delivery of an older epoch than one it applied before. | exists-trace | verified (33 steps) | 61 s |
| `delivery_secrecy` | 2 | What a browser seals to a daemon stays secret unless that daemon's identity or delivery key leaked or ML-KEM broke; no root, delegate or server exception. | all-traces | verified (241 steps) | 22 s |
| `delivery_secrecy_listed` | 2 | What a browser seals for an honest daemon the user linked stays secret unless that daemon's keys leaked, ML-KEM broke, the root leaked, or the user took the box off the secrets index. | all-traces | verified (43 steps) | 6 s |
| `exec_relisted_foreign` | 2 | That last exception is reachable: once the box is off the index, its id can be listed for a machine the adversary controls, which is sealed what the id names. | exists-trace | verified (51 steps) | 120 s |
| `no_seal_after_unlist` | 2 | A box taken off the secrets index is sealed nothing more unless it is listed again. | all-traces | verified (6 steps) | 3 s |
| `delivery_authenticity` | 5 | A daemon that pins an honest user's root applies only what a delegate of that user sealed for this daemon under this challenge, at this epoch, unless that delegate's key leaked before the daemon recorded its revocation. | all-traces | verified (166 steps) | 19 s |
| `no_content_rollback` | 6 | Whatever a daemon applies after a delivery was sealed after that delivery applied: a held-back or replayed delivery never lands on a newer one. | all-traces | verified (2 steps) | 0 s |
| `no_epoch_rollback` | 6 | A delivery a daemon applies after another was composed from no older a version of the secrets index, unless the daemon lost its record in between. | all-traces | verified (17 steps) | 3 s |
| `applied_once` | 6 | A daemon applies each challenge at most once. | all-traces | verified (4 steps) | 3 s |

What the secret-delivery theory establishes, against a server that stores and relays every
delivery, serves every binding, delivery key, challenge and sealed secrets index, chooses which
version of the index a browser reads, and chooses which deliveries to send and when:

- **Only the daemon reads what is sealed to its identity**, unless its own identity or delivery
  key leaked or ML-KEM broke. A key the server substitutes for that identity fails the browser's
  checks of the root's binding and the identity's statement; even the root and the delegate
  leaking expose nothing a browser sealed to an honest daemon's identity.
- **Only the boxes the user listed receive anything, under the identity listed.** A browser
  seals only to a box on the account's secrets index, whose entry names the identity the root
  bound when the box was linked or the user added it, one identity per daemon id. The server can
  put no other machine under a box's id, and a box taken off the index is sealed nothing more.
- **Only the account writes it.** The server holds every delivery key, yet a daemon applies only
  what a delegate of its pinned root signed, for that daemon, the challenge it holds and the
  epoch the delivery was composed at. A leaked delegate writes only until the daemon records its
  revocation.
- **Content never rolls back.** A daemon opens a delivery only under the challenge it holds and
  draws a new one before writing it, and the server learns a challenge only once it is drawn,
  so whatever a daemon applies was sealed after the delivery it holds, a lost record included
  (`Daemon_Reset`). Each challenge is applied once.
- **Nor does the state it was composed from.** Every delivery carries the version of the secrets
  index it was composed from, its epoch, under the delegate's signature; the daemon applies none
  older than the epoch it holds. So a browser the server serves an older copy of the account's
  secrets (the index and every record it names, kept from before) cannot land it on a box that
  applied a newer one, unless that box lost its record, which `exec_older_epoch_after_reset`
  shows is the one way through.

What stays outside the model: the index's own sealing and which version a browser reads (the
server chooses it freely, an over-approximation), the profile and connection records the index
names by version, and the mark each browser keeps of the newest index it opened. A browser that
never opened a newer index, sealing for a box that lost its record or never held a newer epoch,
cannot tell an older copy from the current one (see [What is not modelled](#what-is-not-modelled)).
The model also takes the daemon's record writes as durable in order, which the daemon gets by
flushing each file and its directory (`writeOwnerOnly`, `apps/daemon/src/services/daemon-secrets.ts`).

`delivery_authenticity` assumes the daemon pins an honest root; `merkur_box_link.spthy` proves
which root a linked daemon pins (`daemon_root_agreement`, `local_root_agreement`).

## What is modelled

**Roles.** The user root signs browser delegations and daemon bindings. The server (with the
key service) signs a session capability and sends the daemon an offer over the control link.
The browser has a delegate key, plus a one-use ML-KEM key and nonce for each connection. The
daemon has a permanent identity key and a process-ephemeral Noise static key. The edge and
every other network path, including the server's replies to the browser, belong to the
adversary.

**Genesis** (`merkur_session.spthy`).

1. *Issuance.* The browser's request to the server is the one authenticated channel in the
   model, a linear fact standing for TLS plus the access token. The server signs
   `cap = <u, g, b, d, s, k = H(identity key), q = H(nonce, ek)>` and puts the offer
   `(d, u, g, s, nonce, ek)` on the control link, also a linear fact. Once the capability key
   leaks, the adversary can also inject any offer (`Compromised_Server_Offer`).
2. *Flight 1.* The browser checks the root-signed daemon binding for the identity key the
   server named. It builds the request preamble `(H(token), s, b, d, nonce, ek)` and a prologue
   over `(s, d, H(preamble))`, and writes Noise message 1 under that prologue. The delegate
   signs `preamble || msg1` together with the certificate digest.
3. *Flight 2.* The daemon matches the offer, consuming it: one use per offer, which is the
   replay cache. It checks the capability fields `d, s, u, g, b, k, q`, the root-signed
   certificate, the tombstones and the delegate signature. It then encapsulates, writes Noise
   message 2, and signs a response transcript with its identity key. That transcript binds
   `H(request)`, the delegation-authorization digest, the daemon nonce, the ciphertext and
   message 2. The KDF follows `derive_session_secrets` and then `bind_noise`: the PSK comes
   from `ss` alone, while the direct-upgrade secret and the genesis chaining secret also bind
   the private Noise checkpoint taken after message 2 (modelled as its `ee` term; see the
   abstractions).
4. *Flight 3.* The browser verifies the signature over the response, rebuilt from the fields it
   will act on, before it decapsulates or reads message 2. It then writes message 3, which mixes
   the PSK, with the genesis final MAC under the chaining secret over `(lineage, msg3)`. The
   daemon checks that MAC before it consumes its responder, then completes Noise.
5. *Lineage.* Each end records its genesis chaining secret where it creates it, for
   `Lineage_Reveal`. The daemon may also install its lineage when it sends `session_ready`,
   before the final arrives (`Daemon_Lineage_Before_Final`); the final can then no longer
   complete.

**Rebind** (`merkur_rebind.spthy`). The request carries the generation, the lineage, a fresh
nonce, a one-use ML-KEM key and Noise message 1, MACed under `RS`. The daemon matches the exact
generation of its own state, so a lower or higher one never matches. It answers with a nonce
and ciphertext, and an answer MAC over the response transcript and message 2. Both sides derive
the successor from `RS || ss` and the message-2 checkpoint. The final MAC is under the
tentative `RS'` and the exact attempt digest. The daemon commits (replaces `RS`, advances the
generation) only at the final. The browser keeps both secrets until a reconciliation answer
for the successor generation, MACed under `RS'` and bound to its exact query, promotes it. The
rules also cover a predecessor answer that cancels the pending attempt, daemon expiry or
replacement of an attempt, and the browser abandoning an attempt. Beside the full theory (not
`EXEC_MIN`), the browser dials the daemon's listener, the daemon challenges any direct
connection (the adversary's own included), the browser proves a challenge that arrived on its own
dial under a tentative successor's upgrade secret (behind a rebind) or a held generation's (the
ordinary upgrade, same payload), and the daemon binds the connection under a committed
generation's; the browser joins an edge candidate's routing nonce under a generation it holds,
the daemon selects the candidate whose nonce the edge forwarded, and the browser hears the
answer.

**Record layer** (`merkur_record.spthy`). A `Session` rule stands for an installed Noise
transport: a fresh key per direction, daemon to browser and browser to daemon, a counter per
lane at each sender, an empty set of opened counters per lane at each receiver, and no statement
heard. Each direction names two lanes: its short lane (lane 2 daemon to browser, lane 4 browser
to daemon) and the other direction's short lane, which carries only whole datagrams in this one.
A sender seals each datagram of a lane under that lane's next counter, the nonce being the lane
and the full counter: whole as `<lane, counter, aead(k, <lane, counter>, empty, m)>`, or, on
its short lane only, short as `<f, aead(k, <lane, counter>, f, m)>` with `f = short(low(counter))`
the first byte. The receiver opens a whole datagram under the counter it carries on the lane its
channel byte names, and a short one on its direction's short lane under any counter at all; both
forms check and extend the one set of counters that key and lane opened, and nothing changes on
a refusal. A short datagram's content is `<reference, statement, body>`. The reference is none or
the newest counter of this lane the sender believes the receiver opened; the statement is none
or a counter of the other direction's short lane this end opened, and may also ride in a whole
datagram. A sender's belief moves to a stated counter only when it is newer. The receiver
resolves a reference against what it opened at that counter. The adversary carries every datagram
of every session in both directions, may reveal any direction's key, and sends anything.

**Box link** (`merkur_box_link.spthy`). The browser build pins the box-host authority's public
key. The authority certifies a host's link key for a host id and an application origin, and a
host may hold several certified keys over time. For a new box the browser checks each host's key
against the pin, its own origin and that host's id, and encapsulates a fresh shared secret to
each certified key, keeping one request per host. The adversary carries every request to any
host, as often as it likes, under any box id and origin. The host decapsulates and starts the
box's daemon, which draws its identity key, claim id and link secret and publishes the claim with
its commitment `h(claim, link secret)`. The host seals the code (claim id, link secret) under
`h(ss, box, origin, h(ciphertext), host nonce)` with the box, origin and nonce as associated
data, and answers with the nonce and the sealed code. The browser opens the answer once, with
that host's request only. It checks the claim the server shows against the commitment under the
code's secret, its root signs the binding of the claimed identity key to its user, the daemon id,
its origin and the claim, and it MACs the approval under the link secret and the server's nonce.
The daemon completes on an approval under its own link secret that names its claim and
commitment, and whose root binding names its id, identity key, origin and claim. A machine of the
user's own runs the same claim, approval and completion, but its daemon hands the code to the
user, a linear fact the user's browser consumes, and the code never crosses the network. Any
number of authority keys exist, each pinned by the builds of its releases, and a browser checks
a host's key against the one its build pins. The hosts also answer connector channels under the
same link keys (`Host_Connector`), for any ciphertext and job the adversary sends.

**Connector channel** (`merkur_connector_channel.spthy`). The server names the job id and the
host. The browser checks that host's link key against the authority its build pins, its own
origin and the host id, and encapsulates a fresh shared secret to it under the job's names (job,
host, origin, provider, kind). The host accepts any ciphertext the adversary sends it, as often
as it likes, under its own host id, draws a fresh nonce and sends it in the clear. Each end
derives `h(<'connector', ss, names, h(ciphertext), host nonce, direction>)` for each direction,
and seals every message under its direction's key and counter with associated data
`<'connectormessage', names, host nonce, direction, counter>`; a receiver opens only its next
counter, and only an authentic message advances it. Each message is a fresh secret: the pasted
code and a refresh token one way, the sign-in link and the credential the other. The same link
key also seals box-link codes (`Host_Box_Link`) for any request the adversary sends.

**Secret delivery** (`merkur_secret_delivery.spthy`). A daemon announces its delivery key in a
statement its identity signs, `<'deliverykey', daemon id, key>`, and a fresh challenge it holds.
Linking is abstracted: a user's root signs a binding of a daemon id to an identity key, the
daemon pins that root and the linking browser puts the box on the account's secrets index under
that identity (`List`); or the user links a machine the adversary controls, listed the same way;
or a daemon pins a root the adversary chose. The user may take a box off the index (`Unlist`),
and a leaked root lets the adversary write an index of its own (`List_Forged`). The browser
seals only to a box on the index under the identity listed (`SealListed`), one identity per
daemon id on the index (`OneIdentityPerId`). It checks that its root bound the daemon id to the
identity key the server shows and that the identity announced the key, encapsulates a fresh shared secret to
it, and seals a fresh plaintext under `h(<'secretdelivery', ss, <daemon id, challenge>,
h(ciphertext)>)` with `<'secretdeliveryplain', daemon id, challenge>` as associated data, for
the challenge the server shows. Its delegate signs `<'deliveryauth', daemon id, challenge,
epoch, h(sealed)>`, sent with the root-signed delegation, where the epoch is the version of the
secrets index the delivery was composed from, a natural number the server chooses. The daemon
applies a delivery only when its pinned root signed the delegation for its user and origin, the
delegate signed this delivery for its own id under the challenge it holds, the delegation is not
among its tombstones (the `NotRevoked` restriction), and the epoch is no older than the one it
holds (`EpochNotOlder`); in the same step it draws a new challenge, announces it and holds the
delivery's epoch. A lost or torn record draws one too, applying nothing and holding no epoch
(`Daemon_Reset`).

**Compromise.** Each of these is a rule the adversary may fire at any time:

- the root key, a delegate key, a daemon identity key, or the server capability key leaks
  (session theory);
- any chaining secret a lineage ever held leaks, from either end (`Lineage_Reveal`, reading a
  persistent record written where each secret is created; session and rebind theories);
- every X25519 secret leaks (`DH_Break`, a quantum adversary);
- every ML-KEM decapsulation key leaks (`KEM_Break`; also in the box-link theory);
- a box-host authority's key, any one host link key (which stands for that host being
  compromised), or a user root key leaks (box-link and connector-channel theories);
- one direction's traffic key of any session leaks (record theory);
- a machine of the user's own leaks its identity key and link secret (`Local_Reveal`, box-link
  theory);
- a user root, a delegate, a daemon identity or a daemon delivery key leaks (secret-delivery
  theory).

**Revocation** (session theory). A delegate signs a statement whose target is another
delegation of the same user. The daemon verifies the actor's certificate and the statement.
The adversary delivers it, which models a server that delays or suppresses it. The
`Tombstone` restriction then refuses that delegation at that daemon for genesis and the final.

## Abstractions and why they are sound

Each row names what a reviewer must check against the code.

| Abstraction | Code | Sound? |
| --- | --- | --- |
| One signature per daemon response, standing for the mandatory ML-DSA-87 + P-256 pair | `verify_daemon_identity_signature`, `packages/merkur-e2e/src/hybrid.rs:460` (both verified, 470-480) | Sound for unforgeability: a forgery of the pair needs a forgery of each. The model never breaks a signature scheme, so it says nothing about one breaking alone. |
| Signatures are Tamarin's deterministic `sign/verify`, checked by pattern-matching the signed term | ML-DSA-87 hedged signing, `hybrid.rs:400`; `records.rs:184-297` | Sound for authentication. Hedged signatures differ per call, and the model gives the adversary at most what it has in reality (it can replay a signature it saw). Message recovery from a signature is not modelled; every signed message is sent in clear or is derivable anyway. |
| Each long-term key signs only what the model gives it: the daemon identity key session responses, the root delegations and daemon bindings, a delegate session proofs and revocations. A delegate also signs renewal proofs, under the session-proof context | Contexts: daemon `merkur-session-ready`, `hybrid.rs:58`; its management proofs `merkur-daemon-http` and `merkur-daemon-control`, `identity.rs:21-22`, chosen only through `ManagementPurpose`, `identity_signer.rs:20-30`; root `merkur-browser-delegation`, `merkur-daemon-binding` and `merkur-account-deletion`, delegate `merkur-session-delegation`, `merkur-delegation-revocation`, `merkur-secret-delivery-authorization` and `merkur-secrets-index-authorization`, `user-authorization.ts:25-45`, and the daemon identity's `merkur-secret-delivery-key`, `secret_delivery.rs:35` (both modelled in the secret-delivery theory); a delegate signs only proofs the client core built, through `sign_session_delegation_proof` (`client_session.rs:812`, `driver.rs:361`), and `signSessionDelegationProof` builds its proof from the request itself; the browser's root and delegate signatures, `browser-delegation.ts` renewal proofs, `merkur-e2e/src/renewal.rs:17`, prepared by `merkur-client/src/renewal.rs` and raised with genesis proofs by `merkur-client/src/session.rs` | Sound because every other signature a key makes carries another ML-DSA context and P-256 domain, or, for a renewal proof, another transcript domain (`merkur-session-renewal/delegation` against the genesis proof's `merkur-session-delegation-proof\0`, `hybrid.rs:64`) under the same context, and the daemon verifies against a proof it rebuilds, so it never verifies as a modelled statement: a management proof, a renewal proof or an account deletion gives the adversary nothing the model leaves out. A path that signed caller-chosen bytes under a modelled context would be a signing oracle the model excludes, so every one of these files is followed. |
| ML-KEM-1024 is `kenc(ss, kpk(sk))` / `kdec`, where the encapsulator chooses `ss`; `kdec` only reduces on a well-formed ciphertext | `SessionServerEncapsulation::new`, `hybrid.rs:631`; `SessionClientBootstrap::complete`, `hybrid.rs:594`; `RebindClientBootstrap::complete`, `rebind.rs:485` | IND-CCA KEM idealisation. Implicit rejection (a pseudo-random secret for a bad ciphertext) is collapsed to "no decapsulation"; the browser decapsulates only after the signature or answer MAC verified, so it only ever sees authenticated ciphertexts. |
| Noise `XXpsk3` keeps one DH term: `ck2 = H(ee)`, `h2 = H(prologue, msg1, msg2)`, `ck3 = H(ck2, psk)`, `msg3 = <s_i, MAC_{ck3}(h3)>`, transport key `H(ck3)`. `es`, `se`, and the psk-mode mixing of ephemeral publics into the chaining key are left out | `PendingNoiseInitiator`/`PendingNoiseResponder`/`AwaitingNoisePsk`, `packages/merkur-e2e/src/lib.rs:138-255`; `into_transport`, `lib.rs:431`; client static is fresh per session, `packages/merkur-client/src/auth.rs:147`; daemon static is per process, `lib.rs:341-347` | Sound for every lemma here: dropping KDF inputs, secret or public, only makes the adversary stronger. Both statics are unpinned and never authenticate anyone (the daemon is authenticated by its signature or answer MAC, the browser by its delegate signature or `RS`), so `es` and `se` add only defence-in-depth secrecy, and `ee` alone carries the classical secret. The prologue enters only the handshake hash, as in Noise. The encryption of the statics and the empty payload tags are dropped. The two Split keys are one symbolic key. With all four DH terms, every hash match between the two views has dozens of AC unifiers. |
| The message-2 checkpoint is `ck2` itself (the raw Split of the chaining key after `ee`, `es`) plus `h2` | `AwaitingNoisePsk::new`, `lib.rs:198-207`; `bind_noise`, `hybrid.rs:770-806` | Raw Split is a PRF of `ck2`; using `ck2` gives the adversary the same knowledge. |
| A transcript enters a signature or KDF through its hash: the delegate signs `<h(request), h(certificate)>`, the authorization digest takes `h(proof)`, the genesis KDF salt is `h(response)` without the daemon's ML-DSA signature, and the successor KDF salt is `h(response)` | `build_session_delegation_proof_transcript`, `hybrid.rs:250`; `compute_session_delegation_authorization_digest`, `hybrid.rs:273`; `derive_session_secrets`, `hybrid.rs:687-711`; `derive_rebind_secrets`, `rebind.rs:399-425` | In the symbolic model a hash determines its argument, so signing or keying on `h(t)` binds exactly what `t` binds. The signature is public, so leaving it out of the salt only strengthens the adversary. |
| HKDF-Extract/Expand, HMAC-SHA-512, SHA-512 and every domain separator are one hash `h(<tag, ...>)` and a free `mac/2` | `derive_session_secrets`, `hybrid.rs:687`; `expand_session_secrets`, `hybrid.rs:723`; `rebind_mac`, `rebind.rs:244`; `derive_rebind_secrets`, `rebind.rs:399` | Random-oracle idealisation with distinct tags for distinct domains. The canonical length-prefixed binary framing (`BinaryTranscript`) is assumed injective, as Tamarin pairs are. |
| Transcripts carry the fields that matter; constant domain strings are tags. The response's input-resync point (`next_expected_input_seq`) and the rebind request's attempt counter are omitted | `build_session_response_transcript`, `hybrid.rs:293` (field 5); `build_rebind_request_transcript`, `rebind.rs:103` (field 8) | The resync point is a public integer; omitting it loses agreement on it only. The attempt counter only orders attempts within a generation (`rebind_flow.rs:558`), a liveness property against an older attempt displacing a newer one; the fresh nonce already makes every request unique. |
| The daemon's replay cache and offer match are one linear `ControlOffer` fact consumed per authentication | `PendingSessionRequest::matches`, `apps/daemon/dataplane/src/auth.rs:591`; `claim_request_commitment`, `auth.rs:771`; called at `session/auth_flow.rs:89` and `:181` | The cache has 1024 entries with expiry (`auth.rs:32`); the model assumes it never forgets a commitment within a capability's lifetime. |
| The browser's issuance request to the server is an authenticated linear fact; every server reply crosses the adversarial network | `packages/merkur-client/src/auth.rs:103-131` | The browser trusts nothing in the reply except what the root-signed binding confirms (`auth.rs:117-131`). |
| The browser node id `b` is whatever the capability names | capability check `auth.rs:511`; transcript uses the edge's peer id, `session/auth_flow.rs:94-101` | The edge chooses the peer id, so it is adversarial; that is modelled. |
| Generations are natural numbers matched exactly; the model's generation n is the code's counter n - 1 (Tamarin's naturals start at 1) | `request.counter` checks, `session/rebind_flow.rs:516-521`; `commit_rebind`, `rebind_flow.rs:826-856` | Exact equality is what the code enforces, and the offset is a renaming. |
| Each rebind end's lineage is one state fact (`BSt`, `DSt`) with a phase field (`'idle'`, `'wait'`, `'pend'`, `'query'`) | `RebindState` and its pending attempt, `rebind_flow.rs:651-661`; `RebindKeeper`, `packages/merkur-e2e/src/rebind_keeper.rs:23-38` | The code holds one incumbent and at most one pending attempt per lineage, which is what one injective fact per end expresses. |
| Every chaining secret is pattern-matched as `h(<'hrs', x>)` where a state uses it, and a reveal reads a persistent record of every secret a lineage held | `RebindKeeper` keeps `RS` and the tentative `RS'` in memory, `rebind_keeper.rs:23-38`; the daemon keeps `RebindState.secret` and the held successor, `rebind_flow.rs:651-661` | Every chaining secret is the combiner's `'hrs'` output (genesis and every commit produce exactly that shape), so the match removes no reachable state; it makes the secret's knowledge a goal Tamarin's induction can use. Revealing from the live state would make the reveal rule a source of every lineage state, an endless regress for the prover. |
| Rebind attempt replacement, expiry, reconciliation cancel and browser abandonment are nondeterministic rules returning to the incumbent | `expire_stale_rebind_attempts`, `rebind_flow.rs:975`; `reconcile_flow.rs:45-69`; `RebindKeeper::abandon`, `packages/merkur-e2e/src/rebind_keeper.rs:362` | An over-approximation: it adds behaviours, so it can produce spurious attacks but never hides one. |
| The rebind and reconciliation wire messages do not carry the session id, browser node, counter or attempt digest in clear; the daemon rebuilds them from its state | `handle_session_rebind`, `rebind_flow.rs:418-458`; `reconcile_flow.rs:22-45` | The adversary already knows these values, and the MAC covers the daemon's own copy, so leaving them out of the wire term changes nothing. Re-emitting them would leave Tamarin's source precomputation unbounded. |
| A rebind may start once the daemon sent `session_ready`, before the genesis final | lineage installed at `session/auth_flow.rs:482-501`, before `noise_final` (`lib.rs:5262-5291`) | Session theory: `Daemon_Lineage_Before_Final`, covered by `handoff_secret_daemon`. Rebind theory: the daemon's state exists from `Setup`. |
| Rebind theory: genesis is a `Setup` rule giving one browser and one daemon the same fresh secret and public lineage `L`, plus the genesis final MAC as an oracle | Daemon installs `RebindState { secret, counter: 0, lineage_digest }` at `session/auth_flow.rs:482-501`; browser `RebindKeeper::from_session`, `packages/merkur-e2e/src/rebind_keeper.rs:52-63`; `L = H(genesis response)`, `rebind.rs:86-94` | The composition step, argued above: the session theory's handoff and agreement lemmas prove the premise, and the oracle gives the adversary at least what genesis reveals under the secret. `L` is public because the genesis response is. |
| Rebind theory: the direct-carrier and join rules read the generations each end committed and the browser's tentative successors (persistent `!BHeld`, `!DHeld`, `!BTentative`), not the live state | `challenge_direct_candidate` and `handle_wt_upgrade_proof`, `session/wt_upgrade_flow.rs`; `reconcile_flow::join`; `prove_direct_dial`, `send_join`, `on_joined`, `packages/merkur-client/src/session.rs` and `session/direct.rs` | An over-approximation: either end may act for any generation it ever held, where the code acts only for the current one (the daemon's join also requires no attempt in flight). It adds behaviours only, and leaves the stored `exec_two_rebinds` replay untouched, since the state loops it walks gain no producer. |
| Rebind theory: a generation's direct-upgrade secret is `h(<'hdu', RS>)` of its chaining secret | `bind_noise`, `hybrid.rs`, expands both from the same key as siblings | Stronger for the adversary: here `RS` gives the upgrade secret, which the code's sibling expansion does not. Not modelled: the upgrade secret leaking alone while `RS` stays secret (the WASM realm returns it to the transport worker beside the Noise PSK); no lemma here assumes it secret apart from `RS`. |
| Rebind theory: a challenge the daemon sends on connection `c` reaches only that connection's dialer (`ChalOn`) | The browser dials only a remembered or MAC'd-manifest endpoint, pinned to its certificate hash (`dial_direct_hint`, `session/direct.rs`), and answers a challenge only from that dial (`on_proof`, `prove_direct_dial`) | An assumption: the certificate pin, and the integrity of the endpoint the host remembered (`merkur:last-direct`). A poisoned record can at most point the dial at a transparent relay; the proof still names the daemon's own challenge and connection. |
| Rebind theory: no tombstone restriction | `lib.rs:2711-2757` | Removing a restriction only adds traces, so no rebind lemma depends on revocation. |
| Witnesses name the honest path's milestones and allow one request, answer, query and acknowledgement per generation | `rebind_flow.rs:975`, `reconcile_flow.rs:45-69` | They state that the honest path exists. The safety lemmas range over every behaviour, these included. |
| Revocation is a restriction refusing every check after the tombstone | `validate_certificate_at`, `auth.rs:249-290`; eviction of live, dialing and parked peers, `apps/daemon/dataplane/src/lib.rs:2711-2757` | It assumes eviction is complete: every peer and dial of that delegation, at every later check. |
| One user root, one identity per daemon id, one server key; linking is trusted | `UserAuthorization::new`, `auth.rs:82-137` | Linking ([Linking A Daemon](../../docs/security.md#linking-a-daemon)) is assumed to install the right root key and binding, and the box-link theory proves it does. For secret delivery the browser enforces one identity per daemon id on the account's secrets index (`withBox`, `apps/web/src/app/secrets-index.ts:172`), and seals only to the identity listed; elsewhere a machine the user linked under another daemon's id would still present a binding the root signed. |
| Record theory: ChaCha20-Poly1305 is an ideal AEAD `aead(k, nonce, ad, m)`; the nonce is `<lane, counter>` | `lane_nonce` (lane and sub-lane above a 40-bit counter), `seal_framed_into`, `open_framed_into`, `seal_short_into`, `open_short_into`, `packages/merkur-e2e/src/lib.rs` | Sound for integrity and secrecy under a nonce-respecting AEAD. Nonce reuse leaks nothing symbolically, so `nonce_unique` carries that property alone. Poly1305's forgery bound is not modelled (see the arithmetic argument). |
| Record theory: one key per direction, both directions of a session made by one `Session` rule | the Noise split keys, `send_cipher` and `receive_cipher` of `NoiseTransport`, `packages/merkur-e2e/src/lib.rs` | The session and rebind theories prove how the keys arise; here they are fresh and independent, revealed one at a time. |
| Record theory: two lanes per direction, the short lane and one other; the sub-lane (stream or datagram) is folded into the lane name | `lane_for_channel` and `lane_nonce`, `packages/merkur-e2e/src/lib.rs`; short lane 2 from the daemon, `seal_checked_display_wire`, `apps/daemon/dataplane/src/connection.rs`; lane 4 from the browser, `send_compact_datagram`, `packages/merkur-client/src/session.rs` | Every lane and sub-lane has its own nonce prefix under the direction key, which is what distinct lane names express; the other lane stands for all of them, and a stream record differs from a datagram of its lane in the nonce alone. |
| Record theory: the whole form's associated data is empty and its channel byte is unauthenticated, read only to pick the lane | `seal_framed_into` (`&[]`), `open_inbound_terminal` (`apps/daemon/dataplane/src/lib.rs`) and `on_datagram` (`packages/merkur-client/src/session.rs`) | The model gives the adversary the channel byte; the lane is in the nonce, so a rewritten byte names a nonce the datagram was not sealed under. |
| Record theory: the short form's associated data is the first byte, a public function of the counter | `seal_short_into`, `open_short_into` (`&[first]`), `packages/merkur-e2e/src/lib.rs` | The receiver accepts any first byte with the bit set, not only one whose 7 bits match the counter: an over-approximation. |
| Record theory: a short datagram opens under any counter not yet opened | `short_candidates` and `open_short_into`, `packages/merkur-e2e/src/lib.rs` | An over-approximation of the 7-bit match and the window bound: it adds openings, so every safety lemma holds of the code. That the counter sealed under is among the candidates is the arithmetic argument, not a lemma. |
| Record theory: the replay window is an unbounded set of opened counters, shared by both forms of a lane, extended only by a successful open | `ReplayWindow::check` and `advance`, `replay_datagram`, `packages/merkur-e2e/src/lib.rs` | The code also refuses a counter 1024 or more below its newest; the model admits it: an over-approximation. |
| Record theory: the sender seals short at any counter | `short_datagram_holds`, `packages/merkur-e2e/src/lib.rs` | An over-approximation of honest senders; the bound matters only for the receiver finding the counter, which is the arithmetic argument. |
| Record theory: a reference and a statement are counters inside the content, and the receiver reads a reference as the counter it names | daemon to browser: `LinkSender::reference`, `compact`, `note_acknowledged`, and `LinkReceiver::expand`, `held`, `packages/merkur-codec/src/link.rs`; browser to daemon: `UpSender::note_opened`, `acknowledged`, `reference`, and `UpReceiver::state`, `reference`, `hold`, `expand`, `packages/merkur-codec/src/link_up.rs` | The code sends a distance (counters back on lane 2, blocks of `RESTATE` back on lane 4); both ends know the counter the datagram opened under, so the distance names one counter. Daemon to browser the statement is a display ACK naming a generation and sequence, which `LinkSender::note_acknowledged` maps to the one counter it sealed it under, refusing a sequence sealed twice in its last `REACH` counters: the model takes that map as given (see "What is not modelled"). Browser to daemon the statement is the counter itself, in the display header (`UpReceiver::state`). |
| Record theory: every opened short-lane datagram may be stated and named; both forms may carry a statement | `UpReceiver::hold` (only a datagram it expanded), `apps/daemon/dataplane/src/display/recv.rs` (only a datagram the browser received itself) | An over-approximation: the code states and names fewer counters, and only the newest. |
| Box-link theory: ML-KEM-1024 is the same abstract KEM; the host answers only a ciphertext that decapsulates | `BoxLinkRequest::new`, `packages/merkur-e2e/src/box_link.rs:241`; `BoxHostKey::decapsulate`, `box_link.rs:336` | Implicit rejection gives the host a secret nobody else holds, and a code sealed under it opens for no one, so dropping that answer hides nothing from the adversary. |
| Box-link theory: the code key (HKDF-SHA-512) is one hash `h(<'boxlink', ss, box, origin, h(ciphertext), host nonce>)`; ChaCha20-Poly1305 under a zero nonce is an ideal AEAD `aead(key, ad, code)` with associated data `<'boxlinkcode', box, origin, host nonce>` | `derive_key`, `box_link.rs:110`; `associated_data`, `box_link.rs:124`; `seal_link_code`, `box_link.rs:361`; `BoxLinkRequest::open`, `box_link.rs:263` | Random-oracle and ideal-AEAD idealisation; the length-prefixed names are assumed injective. An ideal AEAD survives key and nonce reuse, so the model cannot express the keystream reuse the host nonce prevents. `seal_key_unique` proves what rules it out: every seal has a key of its own. |
| Box-link theory: the host nonce is fresh for every seal | `seal_link_code` takes it from its caller, `box_link.rs:361`; boxd's link sealer (in the private `merkur-box` repository) draws 32 random bytes for each seal | An assumption about the caller, which this repository does not follow. A repeated nonce would void `seal_key_unique`. |
| Box-link theory: a host certificate is one deterministic signature over `<'hostlinkkey', host, origin, key>`, checked by pattern matching | `certificate_transcript`, `box_link.rs:135`; `verify_box_host_link_key`, `box_link.rs:209`; `certifiedLinkKeys`, `apps/web/src/auth/box-link.ts:34` | Sound for authentication, as for the session theory's signatures. The authority signs nothing else under FIPS 204 context `merkur-box-host-link-key`. |
| Box-link theory: the browser keeps one request per host in a linear fact, and opens an answer once, with the request for the host the answer names | `requestBoxLinks`, `box-link.ts:81`, opening at `box-link.ts:120`; `BoxLinkRequest::open` consumes the request, `box_link.rs:263` | An over-approximation. The code makes one request per listed host (a host listed twice is refused, `box-link.ts:95`) and wipes every request after the first open; the model lets a browser make any number of requests per host and open one answer with each. It adds behaviours only. |
| Box-link theory: a host and the daemon it starts in a box are one trusted party; a host compromise is its link key leaking | boxd starts the daemon and reads its code (`merkur-box`) | The host is trusted as the box's operator. A compromised host can seal any code, and a leaked link key gives the adversary that power (decapsulate and seal as the host). A compromised host can also read its boxes' daemon identity keys, which the model does not give the adversary; no box-link lemma rests on those keys staying secret. |
| Box-link theory: the adversary chooses the box id and origin each request is sealed for, and the box's daemon links to that origin | boxd takes the box name and `serverOrigin` from the create request the server sends, seals for that origin and starts the daemon against it (`merkur-box`); the daemon checks the binding's origin, `apps/daemon/src/cli/link.ts:485` | Exact: the server fills in both values. |
| Box-link theory: the host link key is used for nothing the model leaves out but the connector channel, whose key derivation has another salt | `KEY_SALT`, `box_link.rs:54` (`merkur-box-link\0`); `accept_connector_channel` decapsulates under the same key, `packages/merkur-e2e/src/connector_channel.rs:356`, and derives under `merkur-connector-channel\0`, `connector_channel.rs:53` | In the random-oracle idealisation distinct salts give independent keys, so a connector channel accepted under a host key gives the adversary nothing against a box link, and the reverse. |
| Box-link theory: the claim is `<'claim', claim id, daemon id, identity key>` and its commitment `h(<'claimcommit', claim, link secret>)`; the claim's P-256 key, key commitment, name, platform and custody backend are left out | `deriveDaemonLinkClaimCommitment`, `packages/shared/src/user-authorization.ts:891`; `LinkClaimPayload::commitment`, `packages/merkur-authorization/src/link.rs:90`; checked at `apps/web/src/auth/daemon-link-workflow.ts:178` | The left-out fields are public and committed with the rest; leaving them out loses agreement on them only. The identity key stands for both keys, which the key commitment binds. |
| Box-link theory: the binding is `<'binding', user, root key, daemon id, h(identity key), origin, claim id>` under the root key; its issue time is left out and the root key stands for its commitment | `createDaemonBinding`, `daemon-link-workflow.ts:80`; `verifyRootBinding`, `link.ts:485` | The commitment is a hash of the root key, so it binds the same key. The issue time is a public integer the server's clock window checks; time is not modelled. The root signs a binding under context `merkur-daemon-binding` and nothing else there. |
| Box-link theory: the approval MAC is `mac(<'approvalmac', server nonce, h(payload)>, link secret)` over claim id, commitment, root key and the signed binding; the root epoch is left out | `createDaemonLinkApproval`, `user-authorization.ts:968`; `verifyDaemonLinkApproval`, `user-authorization.ts:1013`; `LinkApprovalPayload::mac`, `link.rs:207`; the daemon's checks of claim id and commitment, `link.ts:387-391` | HMAC-SHA-512 as a free MAC. The root epoch is a public integer; leaving it out loses agreement on it only. |
| Box-link theory: the browser reads the claim once | `approvePermanentDaemonLink` reads it before and after the root unlock and refuses a changed commitment, `daemon-link-workflow.ts:42-62` | The second read's commitment must equal the first's, and the commitment binds the whole claim (SHA-512 collision resistance), so one read stands for both. The model also matches the claim id against the code's, which the browser leaves to the commitment, since the claim id is inside it. |
| Box-link and connector-channel theories: any number of authority keys, each pinned by the builds of its releases, and builds of every pin may run at once; one root per user; a host may hold any number of link keys | `VITE_MERKUR_BOX_HOST_AUTHORITY_KEY`, read in `certifiedLinkKeys`, `box-link.ts:34` | A certificate carries no epoch or expiry, so every key an authority ever certified for a host stays valid under that authority, as the model's many keys per host allow. Rotating the authority is a new key in a new build; old builds still running is an over-approximation. Whether a build pins the current authority is a matter of which web release a browser runs, outside the model. |
| Box-link theory: a machine of the user's own shows its code to the user, who carries it to a browser of their account (a linear fact, so each code is approved once per account); the code never crosses the network | `formatDaemonLinkCode` and the `<origin>/link#<code>` address, `link.ts:372-379`; the browser reads the fragment, `approvePermanentDaemonLink`, `daemon-link-workflow.ts:30` | An assumption: the person who reads the code is the user who runs the command, and the fragment reaches no server. A code a stranger hands the user (phishing) is outside the model; the link token, which the model does not need against a malicious server, is what keeps a stranger's daemon from opening a claim against the account. |
| Connector-channel theory: the KEM, hash and AEAD idealisations of the box link; the keys are `h(<'connector', ss, names, h(ciphertext), host nonce, direction>)`, the associated data `<'connectormessage', names, host nonce, direction, counter>` | `Channel::new`, `packages/merkur-e2e/src/connector_channel.rs:162`; `associated_data`, `connector_channel.rs:197`; `KEY_SALT`, `connector_channel.rs:53`; names encoded at `connector_channel.rs:117` | Random-oracle and ideal-AEAD idealisation, as for the box link; the length-prefixed names are assumed injective. The counter is not on the wire, as in the code. |
| Connector-channel theory: counters are natural numbers starting at one; a receiver opens only its next counter, and only an authentic message advances it | `Channel::seal`, `connector_channel.rs:205`; `Channel::open`, `connector_channel.rs:224` | The code's counters start at zero; the offset is a renaming. Counter exhaustion (`u64::MAX`) is a refusal, which changes no state. |
| Connector-channel theory: the browser binds the host nonce once, before it seals or opens, and keeps one channel per request; the model names the bound channel with a fresh `~ch` | `ConnectorChannelRequest::bind`, `connector_channel.rs:290`; `runConnectorJob`, `apps/web/src/app/connections.ts:326`, which binds the nonce `api.start` returns before the first message | The name only keys the state; it is never sent. |
| Connector-channel theory: the server names the job id, host and origin the host accepts under; the host derives under its own host id | `accept_connector_channel`, `connector_channel.rs:356`; boxd passes its configured host id and application origin (`merkur-box`) | The host id is exact. boxd binds its own configured origin, where the model lets the adversary choose it: an over-approximation. |
| Connector-channel theory: the host nonce is fresh for every accept | boxd draws 32 random bytes for each accept (`merkur-box`) | An assumption about the caller, as for the box link's host nonce; `channel_key_unique` rests on it. |
| Connector-channel theory: every message is a fresh secret, sent in any number and order the ends choose | `runConnectorJob` sends the opening message and the code and reads the host's in order, `connections.ts:326-375` | Over-approximation of the job's message flow; what a message says (a link, a code, a token, a credential, a failure) is not modelled. |
| Connector-channel theory: a host and the job's container are one party; a host compromise is its link key leaking | boxd runs the provider's CLI in a container on the host (`merkur-box`) | The host is trusted as the operator: it sees the credential while the job runs. Every lemma excepts its link key. |
| Secret-delivery theory: the KEM, hash and AEAD idealisations; the key is `h(<'secretdelivery', ss, <daemon id, challenge>, h(ciphertext)>)`, used once under a zero nonce, with associated data `<'secretdeliveryplain', daemon id, challenge>` | `names`, `packages/merkur-e2e/src/secret_delivery.rs:82`; `derive_key`, `secret_delivery.rs:96`; `associated_data`, `secret_delivery.rs:109`; `seal_secret_delivery`, `secret_delivery.rs:173`; `SecretDeliveryKey::open`, `secret_delivery.rs:238`; the challenge passed to `open-secrets`, `apps/daemon/dataplane/src/identity_cli.rs:108-130` | Random-oracle and ideal-AEAD idealisation. Every seal draws a fresh shared secret, so a key is never reused. |
| Secret-delivery theory: the delivery-key statement is one signature over `<'deliverykey', daemon id, key>` by the daemon's identity, standing for the mandatory ML-DSA-87 + P-256 pair | `secret_delivery_key_statement`, `secret_delivery.rs:119`; `verify_secret_delivery_key`, `secret_delivery.rs:136`; signed by `merkur identity` `secret-key`, `apps/daemon/dataplane/src/identity_cli.rs:77-95` | As for the session theory's identity signatures. The identity signs nothing else under `merkur-secret-delivery-key`, and the daemon signs its own key only. |
| Secret-delivery theory: the browser checks the root's binding of the daemon id to the identity key, and the identity's statement over the key; the binding's claim id and issue time are left out | `verifiedSecretDeliveryKey`, `packages/shared/src/user-authorization.ts:465`; `boundIdentity`, `apps/web/src/app/secrets-index.ts:325`; `verifiedDeliveryKeys`, `apps/web/src/app/box-deliveries.ts:93` | The browser takes the binding's claim id and issue time as they are, so it checks nothing about them. |
| Secret-delivery theory: the boxes on the secrets index are the browser's set of `List` entries, `(box id, h(identity key))`; a seal needs its entry with no `Unlisted` since (`SealListed`), a second entry for an id needs an `Unlisted` between (`OneIdentityPerId`), and only a leaked root writes another (`List_Forged`) | `sealSecretsIndex`, `openSecretsIndex`, `withBox`, `withoutBox`, `listedBoxes`, `addableBoxes`, `apps/web/src/app/secrets-index.ts:89-409`; read in `readSecretState` and checked by `verifiedDeliveryKeys`, `sealDeliveries`, `everyBox` and `waitingBoxes`, `apps/web/src/app/box-deliveries.ts:93-266`; written at box creation, when the user adds a box, and at removal, `addLinkedBox` and `removeBoxFromProfiles`, `apps/web/src/app/secret-profiles.ts:559-656` | The index is sealed under the account's vault key and read whole; the model takes the boxes a browser opens on it as current, and leaves out the versions of the profile and connection records it names. The server's box rows are one per id in the model; the code lists, and lets the user add, no id the server shows twice (`listedBoxes`, `addableBoxes`). A missing index holds no box: a box the index does not name is shown to the user, who adds it by hand. |
| Secret-delivery theory: the delegate signs `<'deliveryauth', daemon id, challenge, epoch, h(sealed)>` under the root-signed delegation `<'delegation', user, h(root key), id, delegate key, origin>`; the root epoch and the delegation's lifetime are left out | `secretDeliveryAuthorizationMessage`, `user-authorization.ts:541`; `signSecretDelivery`, `user-authorization.ts:576`; `verifySecretDeliveryAuthorization`, `user-authorization.ts:657` | Root-epoch rotation and time are not modelled; leaving them out lets an old delegation sign, which only strengthens the adversary. |
| Secret-delivery theory: the browser seals under whatever challenge the server shows, at whatever epoch the server serves, a natural number | `sealDeliveries` takes the box's challenge from the server and the epoch from the index it opened, `box-deliveries.ts:188-224`; the epoch is that index's version, `deliverToWaitingBoxes` and the writes in `secret-profiles.ts` and `apps/web/src/app/connections.ts` | Exact for the challenge. For the epoch an over-approximation: the browser seals at the version of an index it opened, which only a browser of the account writes, and refuses one older than it opened before (`indexSeen`, `secrets-index.ts:298`). The code's epochs are 1 and up, and a fresh record holds 0; the model's start at `%1`, which stands for 0, a renaming. The revision, the compare-and-set that keeps two browsers from overwriting each other, is in no key or signature and is not modelled. |
| Secret-delivery theory: the daemon's challenge and the epoch it holds are one state fact per daemon id, the challenge drawn fresh; it applies a delivery only under the challenge it holds, when the delegation is not among its tombstones (`NotRevoked`) and the epoch is no older than the one it holds (`EpochNotOlder`), drawing the next challenge and holding the delivery's epoch in the same step, and a lost record draws a new challenge and holds no epoch (`Daemon_Reset`) | `apply`, `apps/daemon/src/services/daemon-secrets.ts:195`; the held challenge and epoch, drawn as a fresh record's when the record holds none for this daemon id and root, `daemon-secrets.ts:157-171`; authorization and tombstones, then the epoch, `daemon-secrets.ts:251`, then opening; the next challenge and the epoch recorded before any file is written, `daemon-secrets.ts:276`, each write flushed with its directory, `writeOwnerOnly`, `daemon-secrets.ts:543`; one delivery at a time, `daemon-secrets.ts:148` | The code records the next challenge and the epoch, then writes the files; a crash or a failed write between them is a `Daemon_Reset` after the apply, so it never applies again (the model's reset also forgets the epoch, which only strengthens the adversary). A torn or missing record, or one of another daemon id or account root (a relink), draws a new challenge and holds epoch 0, which is `Daemon_Reset`. A refusal changes no state, so the model leaves it out; which browser seals a refused delivery again is the server's and the browsers' liveness, not modelled. Revocation is by order of events, as in the session theory, so that a leaked delegate writes only until the daemon records its revocation rests on the daemon reading its tombstones at each delivery (`daemon-secrets.ts:223`). |
| Secret-delivery theory: linking is a rule binding an honest daemon to a user's root and listing it, beside a foreign machine the user links and lists and a daemon that pins an adversary's root | `merkur_box_link.spthy`; the index entry written after the approval, `addLinkedBox`, `secret-profiles.ts:559` | The link theory proves which root a daemon pins and which identity the browser binds; the extra rules add behaviours only. |

## What is not modelled

- Time: capability and certificate expiry, the 60-second rebind window, the eight-generation
  epoch, control-link freshness, and authorization renewal (`renewal.rs`), which changes no
  keys. Revocation is modelled by order of events, not time.
- The ordinary direct WebTransport upgrade (its proof under the current generation's secret),
  traversal MACs, and edge admission tickets. Only the upgrade of a direct connection that
  carried a rebind is modelled, abstracted as above.
- The record layer only in part: the record theory covers datagrams, their counters, forms,
  replay sets and the references of the short lanes. Not modelled there: the window's lower bound
  and the 7-bit candidates (over-approximated, and argued in arithmetic), the counter's 40-bit
  limit and session retirement, the reject kinds (`Replay`, `Unmatched`, `Auth`; none changes
  state), what a datagram's plaintext codes, and the map from a display ACK's generation and
  sequence to the counter it states: the daemon takes the counter
  among its last `REACH` that carried that sequence. A display datagram's sequence is drawn when the
  frame is built and the frame is sealed once (`seal_checked_display_wire`), and a new Noise session
  starts with no counter to match, so that is the one the browser opened.
- Refusals (`session_rebind_refused`), which change no state on either side.
- OPAQUE, the root envelope, password reset and root-epoch rotation.
- A signature scheme breaking on its own (the composite is modelled as one unforgeable scheme).
- In the link: the link token and poll token, the claim's ten-minute lifetime and the machine
  limit. The tokens are bearer credentials the server issues and checks, so against a server the
  model already treats as the adversary they constrain nothing; they keep a stranger's daemon
  from opening a claim against an account while the server is honest, which no theory here
  assumes. The lifetime is time and the limit is server policy.
- In the connector channel: what each message says, the job's ten-minute container lifetime,
  and the server's job limits.
- In secret delivery: how a delivery is composed, and the secrets index's and the records' own
  sealing under the account's vault key. The index names each profile and connection record by
  version and which connection is active, so a browser opens only those, and refuses an index
  older than one it opened before; what a browser can still not tell is an older copy of the
  index and every record with it, kept from before, when it has never opened a newer one. Such
  a copy can bring back a box removed since, which is then sealed to if the server holds that
  box's keys, and older contents, which a daemon refuses unless it never held a newer epoch or
  lost its record. Also withholding a delivery, which of several deliveries sealed under one
  challenge the server sends, which browser reseals a delivery a daemon refused (one of another
  delegation than the one that signed it), the files the daemon writes and their durability,
  the server's revision count and the status it shows, and re-linking, which carries tombstones
  only within one lineage (`link.ts:451-473`). The index's own authorization, a delegate's
  signature the server checks before it stores a write, guards against an access token alone and
  is not modelled; nor are the removed boxes the index remembers (at most `MAX_REMOVED_BOXES`),
  which only narrow which boxes a browser lists.
- In the connector channel, beyond the above: the server's `done` flag and message index, which
  are unauthenticated and bear on liveness only; the host does not authenticate the browser, so
  the server can run a job as itself; and the refresh-token lease, which the server coordinates.
- In the box link: each host has a link key of its own. The link code's names carry no host id,
  so a key certified for two host ids would let the server pass one host's answer off as the
  other's.
- Browser code integrity. The server serves the web app, so every browser-side check here, the
  authority pin and its rotation included, assumes the browser runs the honest current build.
