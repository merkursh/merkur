---
paths:
  - "packages/merkur-e2e/**"
  - "packages/e2e-wasm/**"
  - "packages/auth/**"
  - "apps/daemon/dataplane/src/session/**"
  - "apps/daemon/dataplane/src/auth.rs"
  - "apps/web/src/session/**"
  - "packages/merkur-authorization/**"
  - "packages/merkur-client/src/auth.rs"
  - "packages/merkur-client/src/rebind.rs"
  - "packages/merkur-codec/src/link.rs"
  - "packages/merkur-codec/src/link_up.rs"
  - "apps/daemon/dataplane/src/connection.rs"
  - "apps/daemon/dataplane/src/display/recv.rs"
  - "docs/session-wire-spec.md"
  - "tools/tamarin/**"
  - "scripts/tamarin.ts"
  - "apps/daemon/dataplane/src/lib.rs"
  - "apps/daemon/dataplane/src/identity_signer.rs"
  - "packages/merkur-client/src/session.rs"
  - "packages/merkur-client/src/renewal.rs"
  - "packages/shared/src/user-authorization.ts"
  - "packages/merkur-client-native/src/driver.rs"
  - "apps/web/src/auth/browser-delegation.ts"
---

# Session bootstrap, delegation, and carrier rebind

Read `docs/security.md` before touching any of this. There is exactly one implementation
of the crypto and wire format: `packages/merkur-e2e`, linked natively by the daemon and
compiled to WASM through `packages/e2e-wasm`, which seals and opens through per-session
buffers in linear memory rather than allocating per frame.

- Every edge signaling authentication starts with a fresh, one-use ML-KEM-1024 browser
  keypair and 32-byte nonce, authorized by a short-lived server ML-DSA-87 capability plus
  the browser's root-signed, fixed-30-day ML-DSA-87 delegation certificate and a delegate
  signature over the exact request transcript. The daemon matches that tuple against the
  authenticated control offer it already holds, verifies the user-root daemon binding and
  its local revocation tombstones, and signs the response with its permanent
  ML-DSA-87 + P-256 identity (both signatures are mandatory), binding the exact responder
  Noise message 2. HKDF-SHA-512 over the ML-KEM shared secret and signed response transcript
  derives the Noise PSK. Direct-upgrade and rebind secrets additionally bind a Rust-private
  Noise chaining-key checkpoint after message 2's `ee` and `es`, before `psk3`; the
  bootstrap type cannot expose those secrets until that binding completes. An in-session
  direct carrier reuses established Noise. There is no
  algorithm negotiation, fallback, or compatibility reader.
- A **carrier rebind** is the one reconnect that skips the server: the session combiner's
  64-byte chaining secret is the only secret allowed to authorize a successor without it.
  The incumbent Noise/direct generation stays usable while a successor is tentative; only
  a fully validated successor triggers the transactional key cut. Bounds live in
  `SessionPolicy` and are mirrored in `packages/config/src/reconnect-policy.ts`.
- The Tamarin theories in `tools/tamarin` model genesis, the rebind, the record layer, daemon linking,
  connector channels and secret delivery, and every lemma is proved. `THEORIES` in `scripts/tamarin.ts` lists the code and spec each
  theory models, and `tools/tamarin/proofs.json` pins those files and the proved theories by
  digest. A commit that changes a transcript, KDF input, MAC tag, message, state transition or receiver check there
  updates the theory and runs `bun run tamarin:prove [theory]`, which records only if every
  lemma verifies. A change that leaves the modelled protocol as it was runs
  `bun run tamarin:confirm "<why>"`. Never confirm a change the theories do not express, and
  never weaken a lemma to make it prove: say what failed. Both run on what is staged.
  `check:tamarin` (pre-commit and CI) refuses a commit with neither, and every followed file,
  `tools/tamarin` and `scripts/tamarin.ts` are security-review paths. A file that comes to hold
  such a message, derivation, MAC or check joins its theory's list in `THEORIES`.
- Bootstrap crypto never enters the per-frame input, display, ACK, FEC, or render path.
- User root and browser delegations are browser-side; the server stores an OPAQUE
  registration record, never a password or hash.
