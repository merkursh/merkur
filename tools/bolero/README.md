# Parser and decompression campaigns

These Bolero targets and the bounded proofs below compile the original production
source. `scripts/fuzz-tests.ts`
generates a separate Cargo workspace under ignored `test-results/bolero/workspace`,
resolves manifest-relative paths to the original checkout, preserves test assets with
symlinks and uses the retained `tools/bolero/Cargo.lock`. Bolero is never added to the
production workspace or its lockfile. Its generator currently pins indexmap to a version
different from production; independent resolution keeps that pin out of shipped crates.

Use Merkur's pinned Rust toolchain, with the rustup shims ahead of system Rust in PATH.
The runner removes ambient RUSTUP_TOOLCHAIN and encoded flags. Instrumented campaigns
use cargo-bolero's scoped rustc-bootstrap option; no production toolchain changes.

```sh
bun run setup:fuzz
bun run test:fuzz:instrumentation
bun run test:fuzz:smoke
bun run test:fuzz:campaign 10000
bun run scripts/fuzz-tests.ts policy
```

`setup:fuzz` pins cargo-bolero 0.13.5; the generated dev dependency pins Bolero 0.13.7.
Smoke directly checks valid encoder seeds and replays random seed 1 without additional
random seeds. Campaigns write those same encoder outputs to each target's corpus before
starting libFuzzer, including complete plain/compressed display frames, a valid compressed
payload, wire handshakes and input runs, authenticated STUN requests and responses, every
signaling message, every user-authorization record, router answers, repair datagrams and
sealed transport frames.
Campaigns use libFuzzer, seed 1, a finite execution budget, the target's `maxLength` from
`targets.json` as maximum input (4 KiB unless a message is longer: 32 KiB for signaling,
whose flight 1 carries a delegation certificate, 16 KiB for authorization records and UPnP
descriptions), a two-second per-input timeout and a
2 GiB engine RSS limit. A campaign or proof builds one package alone, so a target whose
crate leaves a dependency feature to workspace unification names it under `features`:
`merkur-traversal` calls `io::Error::other` on a ring error, which needs `ring/std`. Each target runs sequentially with one engine worker. A compile
sentinel, checked by a removed-instrumentation negative control, refuses a campaign whose
libFuzzer cfg disappeared; encoded Cargo flags would otherwise silently override
cargo-bolero's instrumentation flags.
`test:fuzz:instrumentation` compiles the actual shared sentinel in an isolated,
dependency-free Cargo workspace: engine flags pass and an encoded-flags override fails
with the intended diagnostic.

| Target | Boundary and invariant |
| --- | --- |
| `fuzz_wire` | Canonical framing, exact lengths, handshake and input-run parsing, input-record validation agreement. |
| `fuzz_flow_items` | Flow items (§13.5) under a peer-chosen program of records, segment starts, local pushes and ENDs, confirmations, cuts, new sessions and window changes, at a daemon's end past a real genesis and at a client's: no panic, every item contiguous and inside the largest window granted, nothing after a reset, a finished flow stays finished; every `TunnelReady` and `FlowSet` that parses re-encodes to its input. |
| `fuzz_exec_stream` | The exec stream (§13.7) from either end, read in pieces of an input-chosen size: no panic, every header step takes a byte, and the streams, controls and violation decoded are the same however the input is split. |
| `fuzz_stun` | Both network parsers, real authenticated encoder output, wrong-key and modified-request rejection, response integrity. |
| `fuzz_display_ingress` | Untrusted staged display frames cannot change authoritative terminal state before apply; released slots and budgets recover. |
| `fuzz_display_mz` | Real compressed ingress enforces an MZ payload that decodes to exactly the declared rows, preserves authority on rejection and releases staging ownership. |
| `fuzz_display_roundtrip` | Compressed and plain valid display frames produce equal authority, including duplicate application. |
| `signaling::fuzz_signaling` | Channel `0x00` JSON both ways: an admitted `ClientSignal` or accepted `DaemonSignal` re-serialises and re-parses to itself, every base64url field is the one spelling of its exact length, `parse` agrees with `admit`, and a refusal names only a session id a message could carry. |
| `fuzz_edge_protocol` | The routing preface and splice events in the edge's `[u32 BE][JSON]` framing: an accepted record re-encodes to one record that reads back to it, and trailing bytes never make an event. |
| `fuzz_authorization_records` | Delegations, daemon bindings, revocations, account deletions, link claims and approvals parse only as the exact JSON their encoder writes; a link claim's commitment is its own keys'. |
| `fuzz_session_capability` | An accepted capability segment is canonical base64url of canonical JSON, its commitments decode to themselves, its ids are protocol ids and its lifetime is in bounds. |
| `fuzz_link_code_and_base64url` | A link code is what `format_link_code` writes for what it read; `decode_len` agrees with the `base64` crate's strict decode plus a re-encode check. |
| `fuzz_portmap` | NAT-PMP and PCP answers and gateway announcements: each parser decides from a fixed prefix, every field is its bytes, MAP answers are bound to the request's port and nonce, and the probe and announcement parsers agree. |
| `portmap::upnp::tests::fuzz::fuzz_upnp` | SSDP answers, descriptions and SOAP replies (in-crate, the parsers are private): borrowed fields lie inside the input, chunked bodies decode back, and a control URL's path stays one request-line token. |
| `fuzz_fec_repair` | An accepted repair is its header and exactly the body it declares; a protected batch rebuilds exactly what it lost, and a hostile body restores only missing shards, at lengths that fit. |
| `fuzz_fec_decode` | The Reed-Solomon decode under any masks, shard lengths and buffers writes only the slots it reports, and encode then decode returns every lost shard. |
| `fuzz_noise_open` | On an established XXpsk3 session, peer bytes, forged counters, tampered frames and other lanes' frames are refused and leave the replay window unchanged: held-back genuine frames open once, out of order. The same for short datagrams, which also open under their own counter and never as the whole form. |
| `fuzz_link` | Compact datagrams both ways, as a program of counters and opened plaintexts: no panic, a rebuilt display header is one the wire format writes, and a rebuilt input run codes back to itself. |
| `fuzz_content` | A decoded content descriptor is its own encoding; a forged header or chunk consumes neither the request nor the transfer, the genuine header is admitted once and a chunk opens once, then as a duplicate. |

Valid encoder seeds exercise deeper paths directly and initialize the mutation corpus.
The input limit is an explicit campaign scope; it does not cover all production maximum-size messages,
all allocation failures or the complete protocol. Display tests use the production native
implementation and do not prove browser-specific WASM host behavior. Existing native,
WASM and authenticated transport gates remain required.

Corpus and crash inputs persist separately under `test-results/bolero/corpus/<test-path>` and
`test-results/bolero/crashes/<test-path>`. Rust namespace segments form nested directory
components, giving uploaded paths portable names. Repeated campaigns reuse the corpus;
CI retains both as artifacts. `tools/bolero/corpus/<test-path>`, with `::` written as `__`,
holds a committed corpus per target, minimised with libFuzzer's `-merge=1`; the runner
does not read it, so copy it into the target's `test-results` corpus to start from it.
A crash fails the run and its input must be retained and
replayed before claiming a fix. To replay a specific retained input, use the generated workspace and
cargo-bolero's documented engine arguments; keep the same source and retained lock.

After an intentional production dependency change, run `test:fuzz:update-lock`, review
the tool lockfile diff and rerun source/license/backend policy plus smoke and campaigns.
The command updates workspace members, preserving compatible locked transitive versions.
The production lockfile is never written by this runner.

## Bounded proofs

The `proof_*` harnesses run one closure under two engines. `cargo test` (and
`test:fuzz:smoke`, at 10,000 random inputs each) draws inputs through Bolero's random
engine. Under `cfg(kani)`, `bounded.rs` hands the closure exactly `N` symbolic bytes and a
symbolic length, and Kani checks every input up to `N`, or every event sequence up to its
length; Bolero's own Kani engine always builds a 256-byte symbolic buffer, which kept even
6-byte proofs from finishing. `targets.json` lists the harnesses Kani proves; the others
run only under the random engine.

```sh
bun run setup:kani
bun run test:fuzz:kani                # every proof in targets.json
bun run test:fuzz:kani proof_proto_frame
```

`setup:kani` pins kani-verifier 0.68.0, shared with `tools/ownership-proofs`. The runner
gives each proof Kani's own 25-minute `--harness-timeout`, fails a refuted property, a
timeout, a changed generated lock, and any `kani::cover!` it cannot satisfy: an
unreachable cover means the proof checked nothing. A proof without a verdict in the budget
has its bound halved once and is otherwise left to fuzzing; its header comment records it.
The times in the tables below are an Apple-silicon laptop's; GitHub's hosted x64 runner
takes about half as long again, and the budget is sized for it.

Kani-proven, with the bound and the time the proof took on an M-series Mac:

| Proof | Bound | Property |
| --- | --- | --- |
| `proof_proto_frame` | 24 B, 8 s | An accepted frame is exactly its declared length, re-encodes to itself, and has no accepted prefix. |
| `proof_data_handshake` | 20 B, 1 s | A data handshake has one spelling. |
| `proof_frame_header` | 74 B, 11 s | Every display-header read is inside the checked length, and each in-place patch offset names the parser's bytes. |
| `proof_input_mapping` | all `u32`, 4 s | A wire sequence maps to a local one only inside the proven interval, never to zero, and injectively. |
| `proof_input_serial_order` | all `u32`, 3 s | A high-water never moves back, no two sequences advance on each other, and epochs advance exactly when sequences do. |
| `proof_natpmp_answer` | 16 B, 1 s | A NAT-PMP external-address answer is decided by its first 12 bytes and every accepted field is the byte that names it. |
| `proof_pcp_announce` | 28 B, 1 s | A PCP ANNOUNCE answer is decided by its 24-byte header alone. |
| `proof_announcement_agrees` | 28 B, 1 s | The gateway-announcement listener and the NAT-PMP and PCP probe parsers accept exactly the same answers, with the same epoch and address. |
| `proof_fec_repair_header` | 24 B, 1 s | An accepted repair is its 16-byte header and exactly the body its counts declare, with counts and shard size inside what the codec takes; the shortest is 19 bytes. |

A proof can live in its crate under `cfg(kani)` when it needs the crate's private state; a
`targets.json` entry without `source` names it. `proof_rebind_keeper_chain`
(`packages/merkur-e2e/src/rebind_keeper/proofs.rs`) stubs every outcome the rebind keeper
does not decide itself: a MAC verifies exactly when the harness passed the valid tag, the
reconciliation attempt is the bytes the harness put in the request, and the KEM, the Noise
binding, the transcript and the digests are symbolic. zeroize's `optimization_barrier`, an
empty `asm!`, is stubbed out because Kani models no assembly. The generated workspace links
`packages/shared` beside its members, since `merkur-e2e`'s tests read
`../shared/test-vectors`.

| State-machine proof | Bound | Property |
| --- | --- | --- |
| `proof_rebind_keeper_chain` | 2 operations from any reachable state, 756 s | The generation never moves back and a successor is exactly one ahead; a successor leaves once, by promotion or drop, and only a promotion replaces the incumbent secret; an unproven, stale or other-attempt answer changes nothing; an unverified response leaves the one-use bootstrap. Secrets and attempts are symbolic in their first and last byte only, which the keeper cannot tell from fully symbolic ones because it never reads their bytes; fully symbolic, neither three operations nor two reached a verdict in 15 minutes, most of it unrolling wipes and whole-array comparisons. With `reconcile`'s MAC check removed, Kani refutes "only a proven answer settles". |

Random-engine only, because Kani reached no verdict within the budget:

| Harness | Property | Kani |
| --- | --- | --- |
| `proof_input_run` | An accepted run holds exactly `count` valid records and re-encodes to itself. | No verdict at 24 or 13 bytes. |
| `proof_heartbeat_ladder` | One escalation and at most one failure per ladder, a failure only after the link carried a probe, no timer left due, and the RTO within its floor and ceiling. | No verdict at six events, nor at three with or without round-trip samples. |
| `proof_input_record_canonical` | Every accepted input record is the spelling `build` (and the browser's `encodeKeyRecordInto`) writes for it. | No verdict at 12, 6 or 4 bytes. `proof_input_records_up_to_three_bytes` proves it by enumeration for every record of up to three bytes; that enumeration found the two non-canonical key-text spellings `8684a6ad` refused. |
| `proof_splice_event` | Every splice event a body of up to 40 bytes decodes to reads back from its own record. | No verdict at 40 bytes, unrolling serde_json's scanners. The shortest event is 39 bytes, so half the bound would check nothing. |

Record text is what costs the solver: std validates UTF-8 a word at a time, and a byte-wise
model stubbed in its place did not bring either record proof inside the budget. The STUN
parsers need 60 and 68 bytes for their shortest accepted messages and got no verdict at
64 and 72, so they stay with `fuzz_stun`'s encoder seeds. Code Kani cannot reason about at
all stays with fuzzing and unit tests too: ring's HMAC (assembly) and the `merkur-fec`
codec, whose every path runs NEON, SSSE3 or simd128 intrinsics; its repair header parse
runs none and is proved. JSON parsed by serde_json (signaling, the edge records,
authorization records) stays with fuzzing for the same reason as record text.
