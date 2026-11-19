# Tamarin model of session bootstrap and carrier rebind

Two symbolic (Dolev-Yao) models, proved with [Tamarin](https://tamarin-prover.com) 1.12 and
Maude 3.5:

- `merkur_session.spthy` covers how a terminal session is established between a browser and a
  daemon (the genesis bootstrap) and the carrier rebind that later re-keys it without the
  server, in one theory.
- `merkur_rebind.spthy` covers the carrier rebind on its own. It starts from what genesis
  establishes, one generation-zero chaining secret shared by one browser run and one daemon
  run, and models every rebind flight, the commit, reconciliation, and chaining across
  generations with the same abstractions. The full model is too wide for the prover on the
  rebind, so the rebind lemmas are proved here.

The prose this model checks is in [docs/security.md](../../docs/security.md): Trust Boundaries,
Browser Delegations, Session Establishment, Carrier Rebind. The code it follows is
`packages/merkur-e2e`, `packages/merkur-authorization`, `packages/merkur-client/src/auth.rs` and
`apps/daemon/dataplane/src/{auth.rs,lib.rs,session/*}`.

## Running

The machine is shared: give Tamarin four cores and a heap cap, and prove each lemma on its own
under a time budget.

```sh
cd tools/tamarin
# well-formedness only (about two minutes of precomputation)
tamarin-prover merkur_session.spthy --derivcheck-timeout=0 +RTS -N4 -M10G -RTS
# one all-traces lemma, on the full model
timeout 1800 tamarin-prover merkur_session.spthy --prove=<lemma> \
  --derivcheck-timeout=0 +RTS -N4 -M10G -RTS
# a genesis executability lemma, on the genesis sub-model
timeout 1800 tamarin-prover merkur_session.spthy -D=GENESIS_ONLY --prove=<lemma> \
  --derivcheck-timeout=0 +RTS -N4 -M10G -RTS
# a rebind executability lemma, on the minimal sub-model
timeout 1800 tamarin-prover merkur_session.spthy -D=EXEC_MIN --prove=<lemma> \
  --derivcheck-timeout=0 +RTS -N4 -M10G -RTS
# one lemma of the rebind model (precomputation takes about a second)
timeout 1800 tamarin-prover merkur_rebind.spthy --prove=<lemma> \
  --derivcheck-timeout=0 +RTS -N4 -M10G -RTS
# inspect a proof or an attack
tamarin-prover interactive merkur_session.spthy +RTS -N4 -M10G -RTS
```

The full model is what every all-traces lemma is proved on. The two flags only remove rules:
`GENESIS_ONLY` drops the rebind rules, and `EXEC_MIN` drops the compromise, revocation and
alternative-branch rules (abandon, cancel, reveal, early lineage). Removing rules removes
traces and never adds one, so a trace an `exists-trace` lemma finds in a sub-model is a trace of
the full model. The executability lemmas are proved there because the full model's extra
rules make the search for the honest trace too wide for the budget. The executability lemmas
use `[heuristic=c]` (goals in the order they arise), which reaches the honest trace where the
default ranking does not. Their witnesses are also constrained to one root, daemon, delegation,
browser start and daemon process, which narrows the search and states a stronger fact.

The six `key_*` lemmas are marked `[reuse]`: every later lemma takes them as proved facts
(each says a key is known only after the rule that leaks it fired). Prove them too; each
takes about a minute.

## Lemmas and verdicts

### Full model: `merkur_session.spthy`

Each lemma was proved alone under `timeout 1800` with `+RTS -N4 -M10G -RTS`. The task item
column refers to the properties the model was built to check. 1 executability, 2 secrecy,
3 injective agreement, 4 daemon authentication, 5 browser authorization, 6 rebind replay and
agreement, 7 forward secrecy, 8 key-compromise impersonation. "No verdict" means the prover
neither proved nor refuted the lemma within the budget. It is not evidence either way. No
lemma was falsified.

| Lemma | Task item | Proves | Model | Verdict | Time (s) |
| --- | --- | --- | --- | --- | --- |
| `key_root` | 0 | Helper: the root key is known only after `Root_Reveal`. | full | verified (3 steps) | 49 |
| `key_delegate` | 0 | Helper: a delegate key is known only after its `Delegate_Reveal`. | full | verified (4 steps) | 49 |
| `key_identity` | 0 | Helper: a daemon identity key is known only after its `Identity_Reveal`. | full | verified (4 steps) | 50 |
| `key_server` | 0 | Helper: the capability key is known only after `Server_Compromise`. | full | verified (3 steps) | 50 |
| `key_kem` | 0 | Helper: an ML-KEM decapsulation key is known only after `KEM_Break`. | full | verified (14 steps) | 55 |
| `key_dh` | 0 | Helper: an X25519 secret is known only after `DH_Break`. | full | verified (67 steps) | 158 |
| `exec_genesis` | 1 | An honest genesis completes on both ends (one root, daemon, delegation, browser), with nothing compromised. | GENESIS_ONLY | verified (27 steps) | 268 |
| `exec_genesis_server_compromised` | 1 | The same after the server capability key leaked. | GENESIS_ONLY | verified (28 steps) | 728 |
| `exec_kci` | 1, 8 | The same after the browser's own delegate key and the server key leaked. | GENESIS_ONLY | verified (29 steps) | 265 |
| `exec_rebind_answer` | 1 | The daemon answers a MAC-valid rebind request at generation zero. | EXEC_MIN | no verdict in budget | 1801 |
| `exec_rebind_accept` | 1 | The browser accepts that answer (MAC, decapsulation, successor derivation). | EXEC_MIN | not run: `exec_rebind_answer`, its first step, has no verdict | - |
| `exec_rebind_commit` | 1 | The daemon commits that successor. | EXEC_MIN | not run: `exec_rebind_answer`, its first step, has no verdict | - |
| `exec_rebind` | 1 | A full rebind: the daemon commits and the browser publishes generation one, with nothing compromised. | EXEC_MIN | not run: `exec_rebind_answer`, its first step, has no verdict | - |
| `exec_second_rebind` | 1 | Two consecutive rebinds. | EXEC_MIN | not run: `exec_rebind_answer`, its first step, has no verdict | - |
| `secrecy_browser_key` | 2 | The browser's traffic key is secret unless the daemon identity or root key leaked or both primitive families broke. No server exception: the capability key, control link and issuance replies are adversarial. | full | verified (230 steps) | 564 |
| `secrecy_daemon_key` | 2 | The daemon's traffic key is secret unless the delegate or root key leaked or both families broke. | full | no verdict in budget | 1801 |
| `secrecy_daemon_psk` | 2 | The daemon's Noise PSK is secret unless the delegate or root key leaked or ML-KEM broke. | full | verified (456 steps) | 764 |
| `agreement_browser_injective` | 3 | A completing browser agrees with a daemon run on session, user, delegation, daemon, browser node, full response transcript, PSK and RS, and no other browser run completes on that transcript. | full | verified (20 steps) | 52 |
| `agreement_daemon_injective` | 3 | A committing daemon agrees with a browser run on the same values and traffic key, and no other daemon commit has that key. | full | no verdict in budget | 1800 |
| `daemon_authentication` | 4 | A browser completing with D implies D's identity ran the responder for that exact transcript, even with the server and the browser's own delegate compromised. | full | verified (12 steps) | 53 |
| `browser_authorization_root` | 5 | A daemon accepting a request implies the root certified that delegate key under that delegation id, and no tombstone for it reached the daemon first. | full | verified (94 steps) | 126 |
| `browser_authorization_delegate` | 5 | ... and the holder of that delegation signed this exact request (session, browser node, nonce, KEM key, Noise message 1). | full | verified (188 steps) | 282 |
| `revocation_authenticity` | 5 | A tombstone the daemon applies was signed by a delegate of the same root. | full | verified (17 steps) | 57 |
| `rebind_chain_secret_browser` | 6, 7 | Every chaining secret the browser holds is secret (induction over generations). | full | no verdict in budget | 1801 |
| `rebind_chain_secret_daemon` | 6, 7 | Every chaining secret the daemon holds is secret (induction over generations). | full | no verdict in budget | 1800 |
| `rebind_daemon_commit_unique` | 6 | The daemon commits each generation of a lineage at most once: a replayed request is never accepted twice. | full | no verdict in budget | 1801 |
| `rebind_browser_commit_unique` | 6 | The browser publishes each generation of a lineage at most once. | full | no verdict in budget | 1800 |
| `rebind_agreement_daemon` | 6 | A daemon commit at generation n implies the browser ran exactly that attempt (lineage, generation, attempt digest, key). | full | no verdict in budget | 1800 |
| `rebind_agreement_browser` | 6 | A browser publication of generation n+1 implies the daemon committed exactly that attempt and key at generation n. | full | no verdict in budget | 1800 |
| `rebind_key_secrecy` | 6 | A rebind successor's traffic key is secret. | full | no verdict in budget | 1800 |
| `forward_secrecy_genesis` | 7 | The browser's traffic key stays secret when the identity, root, delegate and server keys leak after completion. | full | no verdict in budget | 1800 |
| `forward_secrecy_genesis_daemon` | 7 | The daemon's traffic key stays secret when the delegate, root, identity and server keys leak after completion. | full | no verdict in budget | 1800 |
| `forward_secrecy_rebind` | 7 | A rebind generation's traffic key stays secret when any chaining secret of the lineage leaks after publication. | full | no verdict in budget | 1800 |
| `pq_secrecy_browser_psk` | 2 | Every X25519 secret leaks: the browser's Noise PSK (ML-KEM only) stays secret unless the identity or root key leaked or ML-KEM broke. | full | no verdict in budget | 1800 |
| `forward_secrecy_browser_psk` | 7 | The browser's PSK stays secret when the identity and root keys leak after completion (ML-KEM unbroken). | full | no verdict in budget | 1800 |
| `pq_secrecy_genesis` | 2 | Every X25519 secret leaks: ML-KEM alone keeps the browser's traffic key. | full | no verdict in budget | 1801 |
| `classical_secrecy_genesis` | 2 | Every ML-KEM key leaks: X25519 alone keeps the browser's traffic key. | full | no verdict in budget | 1800 |
| `kci_delegate_compromise` | 8 | With the browser's own delegate key and the server key leaked before the session, the adversary can neither impersonate D to that browser nor learn its key. | full | no verdict in budget | 1800 |

What the verdicts establish:

- **Genesis is reachable.** The honest exchange completes, also after the server key leaked,
  and also after the browser's own delegate key leaked, so the genesis safety lemmas have
  reachable premises.
- **A compromised server cannot read or steer a session.** `secrecy_browser_key` holds with
  the capability key, the control-link offers and every issuance reply in the adversary's
  hands, and with every X25519 secret or every ML-KEM key leaked (not both). The daemon's PSK
  holds against the same server and against a full X25519 break (`secrecy_daemon_psk`).
- **The daemon is authenticated by its identity key and the root binding alone.**
  `daemon_authentication` and `agreement_browser_injective` hold with the server and the
  browser's own delegate compromised. Only the identity or root key lets the adversary
  impersonate the daemon. That makes `daemon_authentication` the key-compromise-impersonation
  result for authentication. Its secrecy counterpart, `kci_delegate_compromise`, has no verdict.
- **The browser is authorized by the root and its delegate alone.** A daemon accepts only a
  root-certified, untombstoned delegation whose holder signed that exact request, whatever the
  server sent it.

What is not established, and why:

- **Rebind in this model.** No rebind lemma has a verdict here, executability included: the
  first rung (`exec_rebind_answer`) times out even on the minimal sub-model, so the later rungs
  were not run. A rebind trace needs a full genesis first, and every Diffie-Hellman match
  produces AC-unification splits in which the honest case is rarely first. The rebind is
  proved in `merkur_rebind.spthy` instead (below).
- **Forward secrecy, daemon-side traffic-key secrecy and agreement, KCI secrecy, and the
  hybrid lemmas.** These have no verdict. Each lets the adversary hold more (keys revealed after
  completion, every X25519 or every ML-KEM secret), or, on the daemon's side, take every checked
  input from the network, and the search widens past the budget. Two verified lemmas bound what
  is missing. The daemon's PSK (`secrecy_daemon_psk`) holds against a full X25519 break, and the
  traffic keys hash over that PSK. The browser's traffic key (`secrecy_browser_key`) holds when
  either family breaks alone. Forward secrecy, though, has no machine-checked statement here.

### Rebind model: `merkur_rebind.spthy`

Each lemma ran alone with `+RTS -N4 -M10G -RTS` under a `timeout` of 1200 to 1800 s; the
Time column is that run. The executability lemmas use Tamarin's default ranking. Their witness
formulas exclude the abandon, cancel and idle-reconcile events, allow at most one successor
acknowledgement per generation, and allow no leak. That states a stronger fact and keeps the
search off the lineage-state loops. `chain_secret_browser` and `chain_secret_daemon` are marked
`[reuse]`, so any later verdict would assume them. None of the later lemmas has one.

| Lemma | Task item | Proves | Verdict | Time (s) |
| --- | --- | --- | --- | --- |
| `key_kem` | - | Helper: an ML-KEM decapsulation key is known only after `KEM_Break`. | verified (4 steps) | 0 |
| `key_dh` | - | Helper: an X25519 secret is known only after `DH_Break`. | verified (13 steps) | 1 |
| `exec_answer` | 1 | The daemon answers a MAC-valid request at generation zero. | verified (10 steps) | 2 |
| `exec_accept` | 1 | The browser accepts that answer: MAC, decapsulation, successor derivation. | verified (16 steps) | 3 |
| `exec_commit` | 1 | The daemon commits that successor on the browser's final. | verified (21 steps) | 550 |
| `exec_rebind` | 1 | A full rebind: the daemon commits, acknowledges the reconciliation query, and the browser publishes generation one. | verified (28 steps) | 199 |
| `exec_second_answer` | 1 | After a full rebind, the daemon accepts a request MACed under the successor secret at generation one. | no verdict in budget (default ranking 1501 s; `c` and a key-first goal-ranking oracle 1201 s each) | 1501 |
| `exec_two_rebinds` | 1 | Two consecutive full rebinds. | no verdict in budget | 1800 |
| `chain_secret_browser` | 2, 7 | Every chaining secret the browser holds stays secret unless a chaining secret of that lineage leaked or both primitive families broke (induction over generations). | no verdict in budget (default ranking and a key-first goal-ranking oracle, 1800 s each) | 1800 |
| `chain_secret_daemon` | 2, 7 | The same for every chaining secret the daemon holds. | no verdict in budget | 1801 |
| `commit_unique_daemon` | 6 | The daemon commits each generation of a lineage at most once: no request, final or reconciliation replay yields a second commit. | no verdict in budget | 1501 |
| `commit_unique_browser` | 6 | The browser publishes each generation of a lineage at most once. | no verdict in budget | 1501 |
| `agreement_daemon` | 6 | A daemon commit at generation n implies the browser ran exactly that attempt (lineage, generation, attempt digest) and derived that key. | no verdict in budget | 1800 |
| `agreement_browser` | 6 | A browser publication of generation n+1 implies the daemon committed exactly that attempt and key at n and acknowledged that exact query. | no verdict in budget | 1800 |
| `agreement_cancel` | 6 | A browser abandons a tentative successor only on the daemon's own incumbent answer for that exact attempt. | no verdict in budget | 1500 |
| `rebind_key_secrecy` | 2 | A published rebind generation's traffic key is secret. | no verdict in budget | 1501 |
| `forward_secrecy` | 7 | Any chaining secret of the lineage leaking after the browser derived a generation's key does not expose that key. | no verdict in budget | 1500 |

What the verdicts establish:

- **The rebind is reachable.** From a shared generation-zero secret, the daemon answers a
  MAC-valid request. The browser verifies the answer, decapsulates and derives the successor;
  the daemon checks the final MAC and commits. The daemon then acknowledges the exact
  reconciliation query under the successor secret, and the browser publishes generation one.
  A genuine rebind trace exists in the model, so the rebind safety lemmas are not vacuous at
  generation zero.

What is not established:

- **The second generation.** `exec_second_answer` (the daemon accepting a request under
  `RS1`) and `exec_two_rebinds` have no verdict, under the default ranking, the consecutive
  heuristic, or the goal-ranking oracle. The rules chain generations by construction (the
  successor secret and `<'S', gen>` feed the next request), but reachability past generation
  one is not machine-checked.
- **Every rebind safety lemma.** Chain secrecy on both sides, commit uniqueness on both sides,
  agreement in both directions, cancel agreement, rebind key secrecy and forward secrecy have
  no verdict within budget. Chain secrecy needs induction over generations and through the
  lineage-state loop (`BLin`/`DLin` re-entered after abandon, cancel and reconciliation). The
  other lemmas need the same reasoning, or assume chain secrecy (`[reuse]`) and still did not
  close. Uniqueness needs an invariant that a committed generation's lineage state is never
  re-created, which Tamarin's search does not find unaided.

Each of them rests on an invariant the model does not state as a lemma: the lineage state's
generation only grows, and a lineage has one live `DLin`/`DRPend` and one live
`BLin`/`BRWait`/`BRPend`/`BRQuery`.

## What is modelled

**Roles.** The user root signs browser delegations and daemon bindings. The server (with the
key service) signs a session capability and sends the daemon an offer over the control link.
The browser has a delegate key, plus a one-use ML-KEM key and nonce for each connection. The
daemon has a permanent identity key and a process-ephemeral Noise static key. The edge and
every other network path, including the server's replies to the browser, belong to the
adversary.

**Genesis.**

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
   from `ss` alone, while the direct-upgrade secret and `RS0` also bind the private Noise
   checkpoint taken after message 2 (modelled as its `ee` term; see the abstractions).
4. *Flight 3.* The browser verifies the signature over the response, rebuilt from the fields it
   will act on, before it decapsulates or reads message 2. It then writes message 3, which mixes
   the PSK, with the genesis final MAC under `RS0` over `(lineage, msg3)`. The daemon checks
   that MAC before it consumes its responder, then completes Noise.

**Rebind.** The request carries the generation (Peano: `'zero'`, `<'S', g>`), the lineage, a
fresh nonce, a one-use ML-KEM key and Noise message 1, MACed under `RS`. The daemon
pattern-matches the exact generation, so a lower or higher one never matches. It answers with
a nonce and ciphertext, and an answer MAC over the response transcript and message 2. Both
sides derive the successor from `RS || ss` and the message-2 checkpoint. The final MAC is
under the tentative `RS'` and the exact attempt digest. The daemon commits (replaces `RS`,
advances the generation) only at the final. The browser keeps both secrets until a
reconciliation answer for the successor generation, MACed under `RS'` and bound to its exact
query, promotes it. The rules also cover a predecessor answer that cancels the pending
attempt, daemon expiry or replacement of an attempt, the browser abandoning an attempt, and a
rebind starting before the genesis final arrives.

**Compromise.** Each of these is a rule the adversary may fire at any time:

- the root key, a delegate key, a daemon identity key, or the server capability key leaks;
- any chaining secret a lineage ever held leaks, from either end (`Lineage_Reveal`, reading a
  persistent record written where each secret is created);
- every X25519 secret leaks (`DH_Break`, a quantum adversary);
- every ML-KEM decapsulation key leaks (`KEM_Break`).

**Revocation.** A delegate signs a statement whose target is another delegation of the same
user. The daemon verifies the actor's certificate and the statement. The adversary delivers
it, which models a server that delays or suppresses it. The `Tombstone` restriction then
refuses that delegation at that daemon for genesis, final, rebind and rebind commit. That
matches the daemon evicting live, dialing and parked peers on a revocation.

**The rebind model.** `merkur_rebind.spthy` keeps the rebind rules of the full model with the
same terms. `Setup` stands for a completed genesis. It creates one lineage: a public lineage
digest `L`, the session id, browser node and daemon id, the daemon's process Noise static, and a
generation-zero chaining secret `RS0` that exactly one browser state and one daemon state hold
and that leaks only through `Lineage_Reveal`. The identifiers live in a persistent `!Lin` fact,
so the lineage state carries only `(L, generation, RS)`. There is no revocation restriction. A
tombstone only refuses rebinds, so leaving it out gives the adversary more, never less.

## Abstractions and why they are sound (or not)

Each row names what a reviewer must check against the code.

| Abstraction | Code | Sound? |
| --- | --- | --- |
| One signature per daemon response, standing for the mandatory ML-DSA-87 + P-256 pair | `verify_daemon_identity_signature`, `packages/merkur-e2e/src/hybrid.rs:460` (both verified, 470-480) | Sound for unforgeability: a forgery of the pair needs a forgery of each. The model never breaks a signature scheme, so it says nothing about one breaking alone. |
| Signatures are Tamarin's deterministic `sign/verify`, checked by pattern-matching the signed term | ML-DSA-87 hedged signing, `hybrid.rs:400`; `records.rs:184-297` | Sound for authentication. Hedged signatures differ per call, and the model gives the adversary at most what it has in reality (it can replay a signature it saw). Message recovery from a signature is not modelled; every signed message is sent in clear or is derivable anyway. |
| ML-KEM-1024 is `kenc(ss, kpk(sk))` / `kdec`, where the encapsulator chooses `ss`; `kdec` only reduces on a well-formed ciphertext | `SessionServerEncapsulation::new`, `hybrid.rs:631`; `SessionClientBootstrap::complete`, `hybrid.rs:594`; `RebindClientBootstrap::complete`, `rebind.rs:485` | IND-CCA KEM idealisation. Implicit rejection (a pseudo-random secret for a bad ciphertext) is collapsed to "no decapsulation"; the browser decapsulates only after the signature or answer MAC verified, so it only ever sees authenticated ciphertexts. |
| Noise `XXpsk3` keeps one DH term: `ck2 = H(ee)`, `h2 = H(prologue, msg1, msg2)`, `ck3 = H(ck2, psk)`, `msg3 = <s_i, MAC_{ck3}(h3)>`, transport key `H(ck3)`. `es`, `se`, and the psk-mode mixing of ephemeral publics into the chaining key are left out | `PendingNoiseInitiator`/`PendingNoiseResponder`/`AwaitingNoisePsk`, `packages/merkur-e2e/src/lib.rs:116-217`; `into_transport`, `lib.rs:400`; client static is fresh per session, `packages/merkur-client/src/auth.rs:147`; daemon static is per process, `lib.rs:305-316` | Sound for every lemma here: dropping KDF inputs, secret or public, only makes the adversary stronger. Both statics are unpinned and never authenticate anyone (the daemon is authenticated by its signature or answer MAC, the browser by its delegate signature or RS), so `es` and `se` add only defence-in-depth secrecy, and `ee` alone carries the classical secret. The prologue enters only the handshake hash, as in Noise. The encryption of the statics and the empty payload tags are dropped. The two Split keys are one symbolic key. With all four DH terms, every hash match between the two views has dozens of AC unifiers, and the honest trace is out of reach within the budget. |
| The message-2 checkpoint is `ck2` itself (the raw Split of the chaining key after `ee`, `es`) plus `h2` | `AwaitingNoisePsk::new`, `lib.rs:167-176`; `bind_noise`, `hybrid.rs:770-806` | Raw Split is a PRF of `ck2`; using `ck2` gives the adversary the same knowledge. |
| A transcript enters a signature or KDF through its hash: the delegate signs `<h(request), h(certificate)>`, the authorization digest takes `h(proof)`, the genesis KDF salt is `h(response)` without the daemon's ML-DSA signature, and the successor KDF salt is `h(response)` | `build_session_delegation_proof_transcript`, `hybrid.rs:250`; `compute_session_delegation_authorization_digest`, `hybrid.rs:273`; `derive_session_secrets`, `hybrid.rs:687-711`; `derive_rebind_secrets`, `rebind.rs:399-425` | In the symbolic model a hash determines its argument, so signing or keying on `h(t)` binds exactly what `t` binds. The signature is public, so leaving it out of the salt only strengthens the adversary. Nesting full transcripts makes every constraint system several times larger. |
| HKDF-Extract/Expand, HMAC-SHA-512, SHA-512 and every domain separator are one hash `h(<tag, ...>)` and a free `mac/2` | `derive_session_secrets`, `hybrid.rs:687`; `expand_session_secrets`, `hybrid.rs:723`; `rebind_mac`, `rebind.rs:244`; `derive_rebind_secrets`, `rebind.rs:399` | Random-oracle idealisation with distinct tags for distinct domains. The canonical length-prefixed binary framing (`BinaryTranscript`) is assumed injective, as Tamarin pairs are. |
| Transcripts carry the fields that matter; constant domain strings are tags. The response's input-resync point (`next_expected_input_seq`) and the rebind request's attempt counter are omitted | `build_session_response_transcript`, `hybrid.rs:293` (field 5); `build_rebind_request_transcript`, `rebind.rs:103` (field 8) | The resync point is a public integer; omitting it loses agreement on it only. The attempt counter only orders attempts within a generation (`rebind_flow.rs:558`), a liveness property against an older attempt displacing a newer one; the fresh nonce already makes every request unique. |
| The daemon's replay cache and offer match are one linear `ControlOffer` fact consumed per authentication | `PendingSessionRequest::matches`, `apps/daemon/dataplane/src/auth.rs:591`; `claim_request_commitment`, `auth.rs:771`; called at `session/auth_flow.rs:89` and `:181` | The cache has 1024 entries with expiry (`auth.rs:32`); the model assumes it never forgets a commitment within a capability's lifetime. |
| The browser's issuance request to the server is an authenticated linear fact; every server reply crosses the adversarial network | `packages/merkur-client/src/auth.rs:103-131` | The browser trusts nothing in the reply except what the root-signed binding confirms (`auth.rs:117-131`). |
| The browser node id `b` is whatever the capability names | capability check `auth.rs:511`; transcript uses the edge's peer id, `session/auth_flow.rs:94-101` | The edge chooses the peer id, so it is adversarial; that is modelled. |
| Generations are Peano terms matched exactly | `request.counter` checks, `session/rebind_flow.rs:516-521`; `commit_rebind`, `rebind_flow.rs:826-856` | Exact equality is what the code enforces. |
| Revocation is a restriction refusing every check after the tombstone | `validate_certificate_at`, `auth.rs:249-290`; eviction of live, dialing and parked peers, `apps/daemon/dataplane/src/lib.rs:2711-2757` | It assumes eviction is complete: every peer and dial of that delegation, at every later check. |
| Rebind attempt replacement, expiry, reconciliation cancel and browser abandonment are nondeterministic rules returning to the incumbent | `expire_stale_rebind_attempts`, `rebind_flow.rs:975`; `reconcile_flow.rs:45-69`; `RebindKeeper::abandon`, `packages/merkur-e2e/src/rebind_keeper.rs:362` | An over-approximation: it adds behaviours, so it can produce spurious attacks but never hides one. |
| The rebind and reconciliation wire messages do not carry the session id, browser node, counter or attempt digest in clear; the daemon rebuilds them from its state | `handle_session_rebind`, `rebind_flow.rs:418-458`; `reconcile_flow.rs:22-45` | The adversary already knows these values, and the MAC covers the daemon's own copy, so leaving them out of the wire term changes nothing. Re-emitting them would leave Tamarin's source precomputation unbounded. |
| A chaining-secret leak reads a persistent record of every secret a lineage held, matched as the combiner's `h(<'hrs', ...>)` output | `RebindKeeper` keeps `RS` and the tentative `RS'` in memory, `rebind_keeper.rs:23-38`; the daemon keeps `RebindState.secret` and the held successor, `rebind_flow.rs:651-661` | Every chaining secret has that shape, so the match is exact. Revealing from the live state would make the reveal rule a source of every lineage state, an endless regress for the prover. |
| A rebind may start once the daemon sent `session_ready`, before the genesis final | lineage installed at `session/auth_flow.rs:482-501`, before `noise_final` (`lib.rs:5262-5291`) | Modelled by `Daemon_Lineage_Before_Final`. |
| Rebind model: genesis is a `Setup` rule giving one browser and one daemon the same secret `RS0` and lineage `L` | Daemon installs `RebindState { secret, counter: 0, lineage_digest }` at `session/auth_flow.rs:482-501`; browser `RebindKeeper::from_session`, `packages/merkur-e2e/src/rebind_keeper.rs:52-63`; `L = H(genesis response)`, `rebind.rs:86-94` | A composition assumption. It holds if genesis delivers `RS0` to exactly the two honest ends and keeps it secret, which the full model states as `rebind_chain_secret_*` at generation zero but has no verdict for. `L` is public because the genesis response is. |
| Rebind model: no tombstone restriction | `lib.rs:2711-2757` | Removing a restriction only adds traces, so no rebind lemma depends on revocation. |
| Rebind model witnesses exclude abandon, cancel and idle reconciliation and repeat acknowledgements | `rebind_flow.rs:975`, `reconcile_flow.rs:45-69` | They state that the honest path exists. The safety lemmas range over every behaviour, these included. |
| One user root, one identity per daemon id, one server key; linking is trusted | `UserAuthorization::new`, `auth.rs:82-137` | Linking ([Linking A Daemon](../../docs/security.md#linking-a-daemon)) is assumed to install the right root key and binding. |

## What is not modelled

- Time: capability and certificate expiry, the 60-second rebind window, the eight-generation
  epoch, control-link freshness, and authorization renewal (`renewal.rs`), which changes no
  keys. Revocation is modelled by order of events, not time.
- The direct WebTransport upgrade secret, traversal MACs, and edge admission tickets. The
  upgrade secret is derived exactly as `RS` is, so the same lemmas would apply to it.
- The record layer: nonces, counters and replay windows on terminal traffic.
- Refusals (`session_rebind_refused`), which change no state on either side.
- OPAQUE, the root envelope, password reset and root-epoch rotation.
- A signature scheme breaking on its own (the composite is modelled as one unforgeable scheme).
