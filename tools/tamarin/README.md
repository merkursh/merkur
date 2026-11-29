# Tamarin models of session bootstrap, carrier rebind and box linking

Three symbolic (Dolev-Yao) theories, proved with [Tamarin](https://tamarin-prover.com) 1.12 and
Maude 3.5. Every lemma in every theory is proved; the tables below give each one's step count.

- `merkur_session.spthy` covers how a terminal session is established between a browser and a
  daemon (genesis), up to the lineage each end installs: a genesis chaining secret, which the
  adversary may also reveal. Its handoff lemmas prove what the rebind theory starts from.
- `merkur_rebind.spthy` covers the carrier rebind that re-keys a session without the server:
  every rebind flight, the commit, reconciliation, and chaining across generations. A `Setup`
  rule installs the lineage genesis hands over, and the adversary gets the one value genesis
  computes from that secret (the genesis final MAC) for any message it chooses.
- `merkur_box_link.spthy` covers linking a hosted box: the browser's request to each certified
  box host, the host's sealed link code, and the link claim and approval that bind the box's
  daemon to the user's root. It stands alone: it shares no state with the other two.

The prose these theories check is in [docs/security.md](../../docs/security.md): Trust
Boundaries, Browser Delegations, Session Establishment, Carrier Rebind, Linking A Daemon. The
code each theory follows is listed under its name in `THEORIES` in `scripts/tamarin.ts`: every
file its abstractions cite and every file holding a message, derivation, MAC or receiver check it
states, in `packages/merkur-e2e`, `packages/merkur-authorization`, `packages/merkur-client`, the
dataplane's `lib.rs`, `auth.rs` and session flows, `docs/session-wire-spec.md`, and the
browser's and daemon's link code.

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

The box-link theory proves most of its safety lemmas under the default search. The daemon's side
uses two reused helpers stated with `KU` (`host_link_secret`, `approval_origin`): an approval
MAC the adversary builds needs `KU` of the link secret, which a `K` exception never closes. It
also uses an `approval` tactic, which settles the daemon's state and the approval MAC first. The
witnesses use the `s` heuristic and allow one box, one request and one host link key; without
those bounds the search does not end.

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

### Box-link theory: `merkur_box_link.spthy`

Items as in the session table: 1 executability, 2 secrecy, 4 authentication of the box's daemon,
5 authorization by the user's root. Each exception names what the statement assumes intact for a
request to host H under link key ek: the authority key, H's link key ek, and ML-KEM. "Leaked"
below means the key reached the adversary; "broke" means ML-KEM itself fell.

| Lemma | Item | Statement | Kind | Verdict | Time |
| --- | --- | --- | --- | --- | --- |
| `key_root` | - | Helper: a user root key is known only after `Root_Reveal`. | all-traces | verified (3 steps) | 1 s |
| `key_authority` | - | Helper: the box-host authority key is known only after `Authority_Reveal`. | all-traces | verified (3 steps) | 1 s |
| `key_link` | - | Helper: a host link key is known only after that key leaked or ML-KEM broke. | all-traces | verified (4 steps) | 1 s |
| `exec_box_link` | 1 | An honest box link: the browser binds the daemon the host started for its request, and that daemon completes. | exists-trace | verified (20 steps) | 10 s |
| `exec_replayed_request` | 1 | The server replays one request to its host, which seals a second code, and the browser opens one of them. | exists-trace | verified (12 steps) | 1 s |
| `exec_compromised_host_binds` | 1 | With a host's link key leaked, the browser binds a daemon that host never started: the host exception is not vacuous. | exists-trace | verified (14 steps) | 1 s |
| `code_secrecy` | 2 | The link code a browser opens is unknown to the adversary unless the authority key or the host's link key the browser encapsulated to leaked, or ML-KEM broke. | all-traces | verified (25 steps) | 1 s |
| `seal_key_unique` | 2 | No two seals share a key, a replayed request's included, so no two codes share a key and AEAD nonce. It follows from the fresh host nonce alone, so it states that assumption's consequence. | all-traces | verified (2 steps) | 0 s |
| `code_authenticity` | 4 | The code a browser opens is one its host sealed for exactly that request, box and origin, under the key the browser encapsulated to. | all-traces | verified (16 steps) | 1 s |
| `box_binding` | 4, 5 | The user's root binds only the identity key of the daemon the host started for that browser's request, box and origin: the server cannot answer the claim with a daemon key of its own. | all-traces | verified (570 steps) | 40 s |
| `daemon_completion` | 5 | A box's daemon completes under an honest user's root only on that user's browser binding exactly that daemon and identity key. | all-traces | verified (11 steps) | 1 s |
| `host_link_secret` | - | Helper: the link secret of a box started for an honest browser's request is never derived by the adversary unless that host's link key leaked or ML-KEM broke. | all-traces | verified (51 steps) | 2 s |
| `approval_origin` | - | Helper: a daemon accepts an approval only as a browser made it under the same link secret, user and root, or once the adversary derived that secret. | all-traces | verified (5 steps) | 0 s |
| `daemon_root_agreement` | 4, 5 | A box's daemon started for an honest browser's request completes only under that browser's user and that user's own root key, unless the host's link key leaked or ML-KEM broke: the server cannot have it pin a root of its choosing. | all-traces | verified (139 steps) | 3 s |

What the box-link theory establishes, against a server that controls every message and chooses
which request reaches which host, how often, and for which box and origin, unless the authority
key or the host's link key leaked or ML-KEM broke:

- **The code stays with the browser and the host.** Of everyone but the host, only the browser
  that made the request learns the code. Every seal has a key of its own; that one holds
  unconditionally, given a fresh host nonce.
- **The binding names the host's daemon.** The browser's root binds only the identity key of the
  daemon the certified host started for that request, so the server cannot have its own daemon
  bound. A compromised host can, which `exec_compromised_host_binds` shows is reachable.
- **The daemon pins its requester's root.** A box's daemon started for a browser's request
  completes only under that browser's user and root key, and only on that user's binding of it.
  The second half needs only the root key intact.

The session theory assumes linking installs the right root key and binding. For a hosted box
this theory proves it from both ends. A local machine's code reaches the browser through the
user, out of band, and that channel is not modelled.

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
commitment, and whose root binding names its id, identity key, origin and claim.

**Compromise.** Each of these is a rule the adversary may fire at any time:

- the root key, a delegate key, a daemon identity key, or the server capability key leaks
  (session theory);
- any chaining secret a lineage ever held leaks, from either end (`Lineage_Reveal`, reading a
  persistent record written where each secret is created; session and rebind theories);
- every X25519 secret leaks (`DH_Break`, a quantum adversary);
- every ML-KEM decapsulation key leaks (`KEM_Break`; also in the box-link theory);
- the box-host authority's key, any one host link key (which stands for that host being
  compromised), or a user root key leaks (box-link theory).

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
| Each long-term key signs only what the model gives it: the daemon identity key session responses, the root delegations and daemon bindings, a delegate session proofs and revocations. A delegate also signs renewal proofs, under the session-proof context | Contexts: daemon `merkur-session-ready`, `hybrid.rs:58`; its management proofs `merkur-daemon-http` and `merkur-daemon-control`, `identity.rs:21-22`, chosen only through `ManagementPurpose`, `identity_signer.rs:20-30`; root `merkur-browser-delegation`, `merkur-daemon-binding` and `merkur-account-deletion`, delegate `merkur-session-delegation` and `merkur-delegation-revocation`, `user-authorization.ts:23-27`; a delegate signs only proofs the client core built, through `sign_session_delegation_proof` (`client_session.rs:812`, `driver.rs:361`), and `signSessionDelegationProof` builds its proof from the request itself; the browser's root and delegate signatures, `browser-delegation.ts` renewal proofs, `merkur-e2e/src/renewal.rs:17`, prepared by `merkur-client/src/renewal.rs` and raised with genesis proofs by `merkur-client/src/session.rs` | Sound because every other signature a key makes carries another ML-DSA context and P-256 domain, or, for a renewal proof, another transcript domain (`merkur-session-renewal/delegation` against the genesis proof's `merkur-session-delegation-proof\0`, `hybrid.rs:64`) under the same context, and the daemon verifies against a proof it rebuilds, so it never verifies as a modelled statement: a management proof, a renewal proof or an account deletion gives the adversary nothing the model leaves out. A path that signed caller-chosen bytes under a modelled context would be a signing oracle the model excludes, so every one of these files is followed. |
| ML-KEM-1024 is `kenc(ss, kpk(sk))` / `kdec`, where the encapsulator chooses `ss`; `kdec` only reduces on a well-formed ciphertext | `SessionServerEncapsulation::new`, `hybrid.rs:631`; `SessionClientBootstrap::complete`, `hybrid.rs:594`; `RebindClientBootstrap::complete`, `rebind.rs:485` | IND-CCA KEM idealisation. Implicit rejection (a pseudo-random secret for a bad ciphertext) is collapsed to "no decapsulation"; the browser decapsulates only after the signature or answer MAC verified, so it only ever sees authenticated ciphertexts. |
| Noise `XXpsk3` keeps one DH term: `ck2 = H(ee)`, `h2 = H(prologue, msg1, msg2)`, `ck3 = H(ck2, psk)`, `msg3 = <s_i, MAC_{ck3}(h3)>`, transport key `H(ck3)`. `es`, `se`, and the psk-mode mixing of ephemeral publics into the chaining key are left out | `PendingNoiseInitiator`/`PendingNoiseResponder`/`AwaitingNoisePsk`, `packages/merkur-e2e/src/lib.rs:116-217`; `into_transport`, `lib.rs:400`; client static is fresh per session, `packages/merkur-client/src/auth.rs:147`; daemon static is per process, `lib.rs:305-316` | Sound for every lemma here: dropping KDF inputs, secret or public, only makes the adversary stronger. Both statics are unpinned and never authenticate anyone (the daemon is authenticated by its signature or answer MAC, the browser by its delegate signature or `RS`), so `es` and `se` add only defence-in-depth secrecy, and `ee` alone carries the classical secret. The prologue enters only the handshake hash, as in Noise. The encryption of the statics and the empty payload tags are dropped. The two Split keys are one symbolic key. With all four DH terms, every hash match between the two views has dozens of AC unifiers. |
| The message-2 checkpoint is `ck2` itself (the raw Split of the chaining key after `ee`, `es`) plus `h2` | `AwaitingNoisePsk::new`, `lib.rs:167-176`; `bind_noise`, `hybrid.rs:770-806` | Raw Split is a PRF of `ck2`; using `ck2` gives the adversary the same knowledge. |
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
| One user root, one identity per daemon id, one server key; linking is trusted | `UserAuthorization::new`, `auth.rs:82-137` | Linking ([Linking A Daemon](../../docs/security.md#linking-a-daemon)) is assumed to install the right root key and binding. |
| Box-link theory: ML-KEM-1024 is the same abstract KEM; the host answers only a ciphertext that decapsulates | `BoxLinkRequest::new`, `packages/merkur-e2e/src/box_link.rs:241`; `BoxHostKey::decapsulate`, `box_link.rs:336` | Implicit rejection gives the host a secret nobody else holds, and a code sealed under it opens for no one, so dropping that answer hides nothing from the adversary. |
| Box-link theory: the code key (HKDF-SHA-512) is one hash `h(<'boxlink', ss, box, origin, h(ciphertext), host nonce>)`; ChaCha20-Poly1305 under a zero nonce is an ideal AEAD `aead(key, ad, code)` with associated data `<'boxlinkcode', box, origin, host nonce>` | `derive_key`, `box_link.rs:110`; `associated_data`, `box_link.rs:124`; `seal_link_code`, `box_link.rs:361`; `BoxLinkRequest::open`, `box_link.rs:263` | Random-oracle and ideal-AEAD idealisation; the length-prefixed names are assumed injective. An ideal AEAD survives key and nonce reuse, so the model cannot express the keystream reuse the host nonce prevents. `seal_key_unique` proves what rules it out: every seal has a key of its own. |
| Box-link theory: the host nonce is fresh for every seal | `seal_link_code` takes it from its caller, `box_link.rs:361`; boxd's link sealer (in the private `merkur-box` repository) draws 32 random bytes for each seal | An assumption about the caller, which this repository does not follow. A repeated nonce would void `seal_key_unique`. |
| Box-link theory: a host certificate is one deterministic signature over `<'hostlinkkey', host, origin, key>`, checked by pattern matching | `certificate_transcript`, `box_link.rs:135`; `verify_box_host_link_key`, `box_link.rs:209`; `certifiedLinkKeys`, `apps/web/src/auth/box-link.ts:34` | Sound for authentication, as for the session theory's signatures. The authority signs nothing else under FIPS 204 context `merkur-box-host-link-key`. |
| Box-link theory: the browser keeps one request per host in a linear fact, and opens an answer once, with the request for the host the answer names | `requestBoxLinks`, `box-link.ts:81`, opening at `box-link.ts:120`; `BoxLinkRequest::open` consumes the request, `box_link.rs:263` | An over-approximation. The code makes one request per listed host (a host listed twice is refused, `box-link.ts:95`) and wipes every request after the first open; the model lets a browser make any number of requests per host and open one answer with each. It adds behaviours only. |
| Box-link theory: a host and the daemon it starts in a box are one trusted party; a host compromise is its link key leaking | boxd starts the daemon and reads its code (`merkur-box`) | The host is trusted as the box's operator. A compromised host can seal any code, and a leaked link key gives the adversary that power (decapsulate and seal as the host). A compromised host can also read its boxes' daemon identity keys, which the model does not give the adversary; no box-link lemma rests on those keys staying secret. |
| Box-link theory: the adversary chooses the box id and origin each request is sealed for, and the box's daemon links to that origin | boxd takes the box name and `serverOrigin` from the create request the server sends, seals for that origin and starts the daemon against it (`merkur-box`); the daemon checks the binding's origin, `apps/daemon/src/cli/link.ts:485` | Exact: the server fills in both values. |
| Box-link theory: the host link key is used for nothing the model leaves out but the connector channel, whose key derivation has another salt | `KEY_SALT`, `box_link.rs:54` (`merkur-box-link\0`); `accept_connector_channel` decapsulates under the same key, `packages/merkur-e2e/src/connector_channel.rs:356`, and derives under `merkur-connector-channel\0`, `connector_channel.rs:53` | In the random-oracle idealisation distinct salts give independent keys, so a connector channel accepted under a host key gives the adversary nothing against a box link, and the reverse. |
| Box-link theory: the claim is `<'claim', claim id, daemon id, identity key>` and its commitment `h(<'claimcommit', claim, link secret>)`; the claim's P-256 key, key commitment, name, platform and custody backend are left out | `deriveDaemonLinkClaimCommitment`, `packages/shared/src/user-authorization.ts:761`; `LinkClaimPayload::commitment`, `packages/merkur-authorization/src/link.rs:90`; checked at `apps/web/src/auth/daemon-link-workflow.ts:178` | The left-out fields are public and committed with the rest; leaving them out loses agreement on them only. The identity key stands for both keys, which the key commitment binds. |
| Box-link theory: the binding is `<'binding', user, root key, daemon id, h(identity key), origin, claim id>` under the root key; its issue time is left out and the root key stands for its commitment | `createDaemonBinding`, `daemon-link-workflow.ts:80`; `verifyRootBinding`, `link.ts:485` | The commitment is a hash of the root key, so it binds the same key. The issue time is a public integer the server's clock window checks; time is not modelled. The root signs a binding under context `merkur-daemon-binding` and nothing else there. |
| Box-link theory: the approval MAC is `mac(<'approvalmac', server nonce, h(payload)>, link secret)` over claim id, commitment, root key and the signed binding; the root epoch is left out | `createDaemonLinkApproval`, `user-authorization.ts:838`; `verifyDaemonLinkApproval`, `user-authorization.ts:883`; `LinkApprovalPayload::mac`, `link.rs:207`; the daemon's checks of claim id and commitment, `link.ts:387-391` | HMAC-SHA-512 as a free MAC. The root epoch is a public integer; leaving it out loses agreement on it only. |
| Box-link theory: the browser reads the claim once | `approvePermanentDaemonLink` reads it before and after the root unlock and refuses a changed commitment, `daemon-link-workflow.ts:42-62` | The second read's commitment must equal the first's, and the commitment binds the whole claim (SHA-512 collision resistance), so one read stands for both. The model also matches the claim id against the code's, which the browser leaves to the commitment, since the claim id is inside it. |
| Box-link theory: one authority and one root per user; a host may hold any number of link keys | `VITE_MERKUR_BOX_HOST_AUTHORITY_KEY`, read in `certifiedLinkKeys`, `box-link.ts:34` | A certificate carries no epoch or expiry, so every key the authority ever certified for a host stays valid, as the model's many keys per host allow. Rotating the authority is a new build, outside the model. |

## What is not modelled

- Time: capability and certificate expiry, the 60-second rebind window, the eight-generation
  epoch, control-link freshness, and authorization renewal (`renewal.rs`), which changes no
  keys. Revocation is modelled by order of events, not time.
- The ordinary direct WebTransport upgrade (its proof under the current generation's secret),
  traversal MACs, and edge admission tickets. Only the upgrade of a direct connection that
  carried a rebind is modelled, abstracted as above.
- The record layer: nonces, counters and replay windows on terminal traffic.
- Refusals (`session_rebind_refused`), which change no state on either side.
- OPAQUE, the root envelope, password reset and root-epoch rotation.
- A signature scheme breaking on its own (the composite is modelled as one unforgeable scheme).
- In the box link: the link token and poll token, the claim's ten-minute lifetime, the machine
  limit, rotating the authority, and a local machine's out-of-band code. The connector channel,
  which shares the host link key, and secret delivery, sealed to the daemon's own ML-KEM key,
  have no theory.
