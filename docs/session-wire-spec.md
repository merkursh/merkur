# Session Wire Specification

This document specifies, byte for byte, the cryptographic protocol between a Merkur client and a
daemon's dataplane: the server capability, the hybrid ML-KEM/ML-DSA bootstrap fused with
`Noise_XXpsk3`, sealed transport records, the direct upgrade proof, carrier rebind, content
transfer, renewal and flow segments. An implementation built from this text alone interoperates with the daemon
and reproduces the vectors in `packages/shared/test-vectors/`. MUST, MUST NOT, SHOULD and MAY are
normative. `Source:` lines let a reviewer check the text against the code.

Roles: the **client** is always the Noise initiator; the **daemon** is always the Noise responder.
Higher layers (display, input records, the edge relay's routing preface) are outside this
document except where they frame sealed records.

## 1. Notation and Common Encodings

| Notation | Meaning |
| --- | --- |
| `a \|\| b` | Concatenation of byte strings |
| `u8(x)`, `u32be(x)`, `u64be(x)` | Unsigned integer of 1, 4 or 8 bytes, big-endian |
| `u64le(x)` | 8-byte little-endian integer; used only by the P-256 prehash and the Noise nonce |
| `"text"` | The ASCII bytes of the literal, no terminator. `\0` is one zero byte |
| `utf8(s)` | The UTF-8 bytes of a string, unnormalized, no terminator |
| `len(x)` | Length of `x` in bytes |
| `SHA512(x)`, `SHA256(x)` | FIPS 180-4 digests |
| `HMAC(k, m)` | HMAC-SHA-512 (RFC 2104), 64-byte output |
| `Extract(salt, ikm)` | HKDF-Extract with SHA-512 (RFC 5869): `HMAC(salt, ikm)` |
| `Expand(prk, info, L)` | HKDF-Expand with SHA-512 (RFC 5869) |
| `X[a..b]` | Bytes `a` (inclusive) to `b` (exclusive) of `X` |

Every identifier string (`session_id`, `browser_node_id`, `daemon_id`, user and delegation ids)
enters a transcript as its UTF-8 bytes. Every integer in a transcript has the fixed width named
in its table. There are no optional fields and no lists inside binary transcripts: every listed
field is present exactly once, in the listed order.

### 1.1 Binary transcript

Source: `packages/merkur-e2e/src/hybrid.rs::BinaryTranscript`

`T(domain; f1, f2, …, fn)` is:

| Offset | Length | Field | Encoding |
| --- | --- | --- | --- |
| 0 | `len(domain)` | domain | ASCII, no terminator |
| `len(domain)` | 1 | separator | `0x00` |
| … | 1 | tag of field *i* | `u8(i)`, starting at 1 |
| … | 8 | length of field *i* | `u64be(len(value))` |
| … | `len(value)` | value | raw bytes |

The tag/length/value triple repeats for each field in order. A receiver identifies a transcript
of a given kind by its prefix `domain || 0x00` and MUST refuse one whose prefix differs.

### 1.2 Message-1 extension

Source: `packages/merkur-e2e/src/hybrid.rs::bind_session_request_msg1`,
`packages/merkur-e2e/src/rebind.rs::bind_rebind_request_msg1`

Noise message 1 is appended to a request preamble `P` as

```text
bound = P || u64be(tag) || u64be(len(msg1)) || msg1
```

The tag here is **eight bytes**, not the one-byte tag of §1.1: `tag = 7` for a genesis request
and `tag = 8` for a rebind request. `msg1` MUST be non-empty.

### 1.3 Domain hash

Source: `packages/merkur-e2e/src/hybrid.rs::domain_hash`

```text
DH(domain, v) = SHA512(domain || 0x00 || u64be(len(v)) || v)
```

### 1.4 Chaining-secret MAC

Source: `packages/merkur-e2e/src/rebind.rs::rebind_mac`, `rebind_mac_key`

Every MAC keyed by a 64-byte chaining secret `RS` uses a derived key:

```text
K_mac(RS)          = Expand(prk = RS, info = "merkur-rebind/mac", L = 64)
MAC(RS, domain, t) = HMAC(K_mac(RS), domain || u64be(len(t)) || t)
```

`RS` is used directly as the HKDF pseudorandom key (no Extract). Each MAC domain below includes
its trailing `\0` exactly as written. Verification compares all 64 bytes in constant time; a tag
of any other length is refused.

### 1.5 Base64url

Every byte field carried in JSON (signaling, records, the capability) is **canonical unpadded
base64url** (RFC 4648 §5, alphabet `A–Z a–z 0–9 - _`, no `=`). A decoder MUST refuse: an empty
string, any character outside the alphabet, padding, a length whose decoded size is not the
field's exact size, and any string that is not the one canonical encoding of its bytes (the unused
low bits of a final partial group MUST be zero). For a field of exact size `N`, the string length
is `4⌊N/3⌋ + {0,2,3}[N mod 3]`.

Source: `packages/merkur-authorization/src/canonical.rs::decode_len`

## 2. Primitives and Parameters

| Primitive | Exact parameters |
| --- | --- |
| Noise | `Noise_XXpsk3_25519_ChaChaPoly_SHA512` (§5); HASHLEN 64, DHLEN 32, cipher key 32 |
| DH | X25519 (RFC 7748); 32-byte private keys used as given (clamped by X25519), 32-byte public keys |
| AEAD | ChaCha20-Poly1305 (RFC 8439), 32-byte key, 12-byte nonce, 16-byte tag |
| AEAD nonce | `0x00000000 \|\| u64le(n)` for a 64-bit counter `n` (Noise ChaChaPoly encoding) |
| Hash | SHA-512 everywhere except the P-256 prehash (SHA-256) |
| KDF / MAC | HKDF-SHA-512 and HMAC-SHA-512 |
| KEM | ML-KEM-1024 (FIPS 203) |
| Signature | ML-DSA-87 (FIPS 204), pure (not HashML-DSA), with a context string |
| Signature | ECDSA P-256 over a caller-supplied SHA-256 prehash |

There is no algorithm negotiation, version field or key identifier anywhere in the protocol.

### 2.1 ML-KEM-1024

Source: `packages/merkur-e2e/src/hybrid.rs` (constants, `SessionClientBootstrap`,
`SessionServerEncapsulation`)

| Item | Bytes |
| --- | --- |
| Encapsulation key `ek` | 1568 |
| Decapsulation key `dk` | 3168 |
| Ciphertext `ct` | 1568 |
| Shared secret `ss` | 32 |
| Key-generation seed | 64 = `d (32) \|\| z (32)`, i.e. `ML-KEM.KeyGen_internal(d, z)` |
| Encapsulation randomness | 32 = the message `m` of `ML-KEM.Encaps_internal(ek, m)` |

The encapsulator MUST run the FIPS 203 encapsulation-key check (modulus check) and refuse a
failing key. The decapsulator MUST run the FIPS 203 decapsulation-key check (the stored `H(ek)`
matches) before decapsulating. In `@noble/post-quantum` terms: `ml_kem1024.keygen(seed64)`,
`ml_kem1024.encapsulate(ek, m32)`, `ml_kem1024.decapsulate(ct, dk)`.

### 2.2 ML-DSA-87

Source: `packages/merkur-e2e/src/hybrid.rs::verify_ml_dsa87`, `DaemonIdentitySigningKey`

| Item | Bytes |
| --- | --- |
| Key-generation seed ξ | 32 (`ML-DSA.KeyGen_internal(ξ)`) |
| Public key | 2592 |
| Signature | 4627 |
| Hedging randomness `rnd` | 32, fresh per signature |

Every signature is `ML-DSA.Sign(sk, M, ctx)` with the hedged variant and the 32-byte `rnd` given
by the signer, and every verification is `ML-DSA.Verify(pk, M, σ, ctx)`. In `@noble/post-quantum`
terms: `ml_dsa87.sign(M, sk, { context: ctx, extraEntropy: rnd })` and
`ml_dsa87.verify(σ, M, pk, { context: ctx })`. Contexts:

| Context (exact ASCII) | Signer | Message |
| --- | --- | --- |
| `merkur-session-authorization` | Server key service | The capability payload segment's ASCII bytes (§4) |
| `merkur-browser-delegation` | User root | Delegation certificate payload JSON (§6.4) |
| `merkur-daemon-binding` | User root | Daemon binding payload JSON (§6.4) |
| `merkur-session-delegation` | Browser delegate | Genesis proof transcript (§6.5) and renewal proof transcript (§11) |
| `merkur-session-ready` | Daemon identity | Genesis response transcript (§6.7) |
| `merkur-daemon-control` | Daemon identity | Daemon control-link transcript (used by `daemon-identity-composite.json`) |

### 2.3 P-256 half of the daemon identity

Source: `packages/merkur-e2e/src/identity.rs`

The daemon identity is composite: every daemon identity signature is a pair, ML-DSA-87 and P-256,
over the same transcript and context, and both MUST verify.

| Item | Encoding |
| --- | --- |
| Public key | 65 bytes, uncompressed SEC1: `0x04 \|\| X(32) \|\| Y(32)`; MUST be a valid curve point; compressed or other forms are refused |
| Signature | 64 bytes, raw `r(32) \|\| s(32)` big-endian (IEEE P1363), **not DER** |
| Low-S | Required: a receiver MUST refuse `s > n/2` (`n` the group order); `r` and `s` MUST be in `[1, n−1]` |
| Prehash | `D = SHA256(ctx \|\| u64le(len(T)) \|\| T)`; ECDSA signs and verifies `D` directly, with no further hashing |

A signer whose backend produces high-S MUST normalize to `n − s` before sending. An API that
hashes internally is given the preimage `ctx || u64le(len(T)) || T` with SHA-256.

The software backend derives the P-256 scalar from the same 32-byte seed as the ML-DSA key:

```text
for c = 0, 1, 2, …:
    cand = HKDF-SHA-512(salt = empty, ikm = seed, info = "merkur-daemon-identity-p256\0" || u32be(c), L = 32)
    if 0 < int_be(cand) < n: d = cand; stop
```

Vector `daemon-identity-composite.json`: `seedHex` is both the ML-DSA ξ and the P-256 seed above;
`mldsaPublicKey` and `p256PublicKey` (base64url) reproduce exactly from it. `transcript`
(base64url) is signed under ctx `merkur-daemon-control`; both signatures are hedged or randomized,
so an implementation reproduces the keys and MUST verify both signatures, but cannot reproduce the
signature bytes.

### 2.4 Identity and request commitments

Source: `packages/merkur-e2e/src/hybrid.rs::compute_daemon_identity_key_hash`,
`compute_session_request_commitment`

```text
k = SHA512("merkur-daemon-identity-key\0" || mldsa_public_key(2592) || p256_public_key(65))
q = SHA512("merkur-session-request\0" || client_nonce(32) || ek(1568))
```

No length prefixes appear in `k` or `q`; every input has a fixed size. In JSON, `k` and `q` are
canonical base64url of the 64-byte digests.

### 2.5 Labels

Every HKDF info string, hash domain and MAC domain, as exact bytes:

| Label | Use |
| --- | --- |
| `merkur-session/request` | Genesis request transcript domain |
| `merkur-session/response` | Genesis response transcript domain |
| `merkur-session/token-digest` | `DH` of the capability token |
| `merkur-session/request-digest` | `DH` of the bound genesis request |
| `merkur-session/kdf-salt` | Genesis combiner salt (followed by `0x00`) |
| `merkur-session/noise-psk` | Expand info, Noise PSK |
| `merkur-session/direct-upgrade` | Expand info, pre-checkpoint direct-upgrade seed |
| `merkur-session/rebind` | Expand info, pre-checkpoint chaining seed |
| `merkur-session/secondary-salt\0` | Checkpoint binding salt |
| `merkur-session/hybrid-direct-upgrade` | Expand info, final direct-upgrade secret |
| `merkur-session/hybrid-rebind-secret` | Expand info, final chaining secret |
| `merkur-session-delegation-proof\0` | Genesis delegate proof prefix |
| `merkur-session-delegation-authorization\0` | Delegation authorization digest prefix |
| `merkur-daemon-identity-key\0` | `k` |
| `merkur-session-request\0` | `q` |
| `merkur-user-root-key\0` | Root key commitment |
| `merkur-transport-pq` | Noise prologue marker |
| `merkur-rebind/request` | Rebind request transcript domain |
| `merkur-rebind/response` | Rebind response transcript domain |
| `merkur-rebind/answer` | Rebind answer transcript domain |
| `merkur-rebind/request-digest` | `DH` of the bound rebind request (attempt digest) |
| `merkur-rebind/lineage` | `DH` of the genesis response (lineage digest) |
| `merkur-rebind/kdf-salt` | Rebind combiner salt (followed by `0x00`) |
| `merkur-rebind/mac` | Expand info for `K_mac` |
| `merkur-rebind/request-mac\0` | MAC domain, rebind request |
| `merkur-rebind/response-mac\0` | MAC domain, rebind answer |
| `merkur-rebind-refusal-mac\0` | MAC domain, rebind refusal |
| `merkur-rebind-final` | Final-flight transcript domain |
| `merkur-rebind-final/mac\0` | MAC domain, `noise_final` and `rebind_final` |
| `merkur-rebind-reconcile/request` | Reconcile request transcript domain |
| `merkur-rebind-reconcile/response` | Reconcile response transcript domain |
| `merkur-rebind-reconcile/request-mac\0` | MAC domain, reconcile request |
| `merkur-rebind-reconcile/response-mac\0` | MAC domain, reconcile response |
| `merkur-rebind-join/request` | Join request transcript domain |
| `merkur-rebind-join/response` | Join response transcript domain |
| `merkur-rebind-join/request-mac\0` | MAC domain, join request |
| `merkur-rebind-join/response-mac\0` | MAC domain, join response |
| `merkur-session-renewal/intent` | Renewal intent domain |
| `merkur-session-renewal/commitment\0` | Renewal `q` commitment prefix |
| `merkur-session-renewal/delegation` | Renewal delegate proof domain |
| `merkur-session-renewal/request` | Renewal request domain |
| `merkur-session-renewal/response` | Renewal response domain |
| `merkur-session-renewal/request-mac\0` | MAC domain, renewal request |
| `merkur-session-renewal/response-mac\0` | MAC domain, renewal response |
| `merkur.content.direction\0` | Content direction seed info prefix |
| `merkur.content.transfer\0` | Content transfer key info prefix |
| `merkur.content.descriptor\0` | Content header AAD prefix |
| `merkur.content.chunk\0` | Content chunk AAD prefix |
| `merkur.flow.direction\0` | Flow direction seed info prefix |
| `merkur.flow.segment\0` | Flow segment key info prefix |
| `merkur-webtransport-upgrade-proof` | Direct upgrade proof payload tag |
| `merkur-daemon-identity-p256\0` | Software P-256 scalar derivation |

## 3. Carriers and the Signaling Channel

### 3.1 Logical channels

Source: `packages/merkur-wire/src/protocol.rs` (`CHANNEL_*`), `packages/merkur-e2e/src/lib.rs::lane_for_channel`

| Channel id | Name | Payload | Noise lane |
| --- | --- | --- | --- |
| `0x00` | signaling | Plaintext JSON (§3.3) | none |
| `0x01` | pty | Sealed records | 0 |
| `0x02` | ctrl | Sealed records | 1 |
| `0x03` | displayDatagram | Sealed records | 2 |
| `0x04` | displayCommit | Sealed records | 3 |
| `0x05` | displayAck | Sealed records; as short datagrams, input runs too | 4 |
| `0x06` | data hello | Plaintext `[version:u8][kind:u8][nonce:16]` | none |
| `0x07` | graphics content | Content-domain records (§10) | none |
| `0x08` | tunnel flow | Flow-domain segment records (§13) | none |

A channel id outside `0x01..0x05` has no Noise lane; sealing or opening on it MUST fail.

### 3.2 Carrier framing

Source: `packages/merkur-client/src/session.rs::send_sealed_datagram`, `send_compact_datagram`, `on_datagram`,
`seal_reliable`; `apps/daemon/dataplane/src/assets.rs`; `docs/transport.md` (Stream framing)

| Carrier unit | Layout |
| --- | --- |
| Datagram | `channel:u8 \|\| sealed_record` — one sealed record per datagram |
| Short datagram | `(0x80 \| counter mod 128):u8 \|\| ciphertext \|\| tag` (§7.5). It names no channel: from the daemon it is lane 2 (displayDatagram), from the client lane 4 (displayAck) |
| Durable stream | `channel:u8` once at stream start (high bit clear), then repeated `body_len:u32be \|\| body`; for channels `0x01..0x05` each `body` is one sealed record, for `0x00` each `body` is one JSON message |
| Finite stream | `(0x80 \| 0x07):u8 \|\| total:u32be \|\| content_header \|\| chunk_record…` then FIN; `total` is the exact byte count after the 5-byte prefix |
| Rebind candidate proof stream | Repeated `len:u32be \|\| JSON message`; the daemon's replies carry one edge-facing selection byte before that envelope, which the edge strips |
| Direct rebind carrier | A direct connection before its upgrade (§8) carries a rebind's flights and the daemon's replies as JSON records on its ctrl durable stream, unsealed; nothing on it selects |

The edge relay prepends `source_attachment:u64be` once per stream on egress; that prefix is a
relay artifact and never part of a sealed record. The channel byte is not authenticated: binding
a record to its channel comes from the lane-partitioned nonce (§7), so a record moved to another
channel or sub-lane fails its tag. The first byte of a short datagram is authenticated (§7.5).

### 3.3 Signaling JSON

Source: `packages/merkur-wire/src/signaling.rs` (`ClientSignal`, `DaemonSignal`, `is_valid`)

Each message is one JSON object whose `"type"` names it and whose other keys are exactly the
listed fields, in any order. A receiver MUST refuse: unknown keys, missing keys, a key that
appears twice (including `"type"` and keys of the nested certificate object), wrong JSON types,
and trailing data after the object. An integer field is a JSON number with no sign, fraction or
exponent (`-1`, `1.0` and `1e3` are refused) that fits an unsigned 64-bit integer, and every
integer field is further bounded as listed (never above 2^53 − 1). Byte fields are canonical
base64url (§1.5) of the exact size given; a Noise message field decodes to 1–256 bytes. A refused
envelope is dropped before any authentication state is read.

Client → daemon:

| `type` | Fields (bytes after decoding) |
| --- | --- |
| `session_auth` | `session_token` string 1–8192 bytes; `session_id` string 1–128 bytes; `client_nonce` 32; `encapsulation_key` 1568; `delegation_certificate` object (§6.4); `delegation_signature` 4627; `noise_msg1` 1–256 |
| `noise_final` | `data` (Noise message 3) 1–256; `mac` 64 |
| `session_rebind` | `session_id`, `browser_node_id` strings 1–128 bytes; `rebind_counter` integer `< 2^53 − 1`; `attempt` integer `1 ≤ a ≤ 2^53 − 1`; `client_nonce` 32; `encapsulation_key` 1568; `mac` 64; `noise_msg1` 1–256 |
| `rebind_final` | `data` 1–256; `mac` 64 |
| `session_rebind_reconcile` | `session_id`, `browser_node_id` 1–128 bytes; `rebind_counter` `< 2^53 − 1`; `client_nonce` 32; `attempt_digest` 64; `mac` 64; `successor_mac` 64 |
| `session_rebind_join` | `session_id`, `browser_node_id` 1–128 bytes; `rebind_counter` `< 2^53 − 1`; `mac` 64 |
| `session_renew` | `session_id`, `browser_node_id` 1–128 bytes; `rebind_counter` `< 2^53 − 1`; `client_nonce` 32; `session_token` 1–8192 bytes; `delegation_certificate` object; `delegation_signature` 4627; `mac` 64 |
| `webtransport_upgrade_init` | `browser_node_id` 1–128 bytes |
| `webtransport_upgrade_proof` | `proof_hex`: exactly 128 characters `[0-9a-f]` |
| `webtransport_admission_done` | `generation` integer `≤ 2^53 − 1`; `mac` 64 (§8.1) |
| `webtransport_direct_lost` | `temp_peer_id` as in the challenge below; `mac` 64 (§8.1) |

Daemon → client:

| `type` | Fields |
| --- | --- |
| `session_ready` | `daemon_nonce` 32; `ciphertext` 1568; `next_expected_input_seq` integer `1 ≤ x ≤ 2^32 − 1`; `daemon_signature` 4627; `p256_signature` 64; `noise_msg2` 1–256 |
| `auth_failed` | `reason` non-empty string (the daemon sends `"session_rejected"`); unauthenticated |
| `session_rebound` | `daemon_nonce` 32; `ciphertext` 1568; `next_expected_input_seq` `1 ≤ x ≤ 2^32 − 1`; `mac` 64; `noise_msg2` 1–256 |
| `session_rebind_refused` | `reason` string 1–96 bytes; `mac` 64 |
| `session_rebind_reconciled` | `client_nonce` 32; `rebind_counter` integer `≤ 2^53 − 1`; `mac` 64 |
| `session_rebind_joined` | `rebind_counter` integer `≤ 2^53 − 1`; `mac` 64 |
| `session_renewed` | `client_nonce` 32; `rebind_counter` `≤ 2^53 − 1`; `accepted` boolean (JSON `true`/`false`); `expires_at_ms` `≤ 2^53 − 1`; `generation_base` `≤ rebind_counter`; `mac` 64 |
| `webtransport_upgrade_challenge` | `nonce_hex`: 64 characters `[0-9a-f]`; `temp_peer_id`: `wt-pending-` followed by a canonical decimal `u64` (no leading zero except `0`) |

Other signaling messages (path management, candidates, manifests) carry no session keys and are
outside this document.

### 3.4 Peer states and the session id

Source: `apps/daemon/dataplane/src/session/auth_flow.rs::finish_identity_signature`,
`splice_resumed_peer`; `apps/daemon/dataplane/src/lib.rs::handle_noise_final`

The daemon keeps one peer per browser node id (the id under which the edge delivers the client's
signaling). Its states:

| State | Entered when | Left when |
| --- | --- | --- |
| **unauthenticated** | Initially, and while a `session_auth` for the peer is being signed (§12.2 step 10) | — |
| **authenticated** | The daemon has accepted a `session_auth`, derived its secrets and sends `session_ready` | A later `session_auth` for the same node id passes §12.2 steps 1–9 (the peer is unauthenticated until that one completes, and is parked if it fails) |
| **established** | Authenticated, and a Noise transport is installed: the genesis `noise_final` was accepted | As above; a committed rebind replaces the transport and stays established |

The **session id** of an authenticated peer is the `session_id` of the `session_auth` it accepted,
which equals the capability's `s` (§12.2 step 3). It is therefore an id of 1–128 bytes of
`[A-Za-z0-9_-]`. It is the `session_id` of every rebind, reconcile, renewal and upgrade payload,
and the traversal key's info (§8.1). It does not change across rebinds. The client uses the
issuance's `session_id`, which is the same string.

## 4. Session Capability

Source: `packages/merkur-authorization/src/session_capability.rs::parse_session_capability`,
`apps/daemon/dataplane/src/auth.rs::SessionAuthority::validate_at`

The server issues a capability token:

```text
payload_json = {"u":U,"g":G,"b":B,"d":D,"s":S,"k":K,"q":Q,"iat":IAT,"e":E}
segment      = base64url(utf8(payload_json))
signature    = ML-DSA-87 sign over ascii(segment), ctx "merkur-session-authorization"
token        = segment || "." || base64url(signature)
```

| Key | Type | Meaning |
| --- | --- | --- |
| `u` | id | User |
| `g` | id | Browser delegation id |
| `b` | id | Browser node id |
| `d` | id | Daemon id |
| `s` | id | Session id |
| `k` | base64url, 64 bytes | Identity commitment (§2.4) |
| `q` | base64url, 64 bytes | Request commitment (§2.4), or the renewal commitment (§11) |
| `iat`, `e` | integer ms since the Unix epoch | Issued at, expires at |

`payload_json` is exactly `JSON.stringify` of an object with these nine keys in this order, no
whitespace. An id is 1–128 bytes of `[A-Za-z0-9_-]`. The signature covers the ASCII bytes of
`segment`, not the JSON.

Vector `session-authorization-mldsa87.json`: `seedHex` is ξ; `verifyKeyBase64Url` is its public
key; `token` is reproduced exactly with `rnd = extraEntropyHex`; `payload` is the decoded object;
`verifyAtMs` is a time at which it verifies.

## 5. Noise_XXpsk3_25519_ChaChaPoly_SHA512

Source: `packages/merkur-e2e/src/lib.rs` (`PendingNoiseInitiator`, `PendingNoiseResponder`,
`AwaitingNoisePsk`, `NoiseHandshake`), which drives the `snow` crate. The processing below is the
Noise Protocol Framework (revision 34) specialised to this pattern; it reproduces
`noise-xxpsk3.json` exactly.

### 5.1 Symmetric state

```text
InitializeSymmetric: h = "Noise_XXpsk3_25519_ChaChaPoly_SHA512" || zeros(28)   (36 + 28 = 64 bytes)
                     ck = h; k = empty; n = 0
MixHash(d):          h = SHA512(h || d)
HKDF2/3(ck, ikm):    t = HMAC(ck, ikm); o1 = HMAC(t, 0x01); o2 = HMAC(t, o1 || 0x02); o3 = HMAC(t, o2 || 0x03)
MixKey(ikm):         (ck, tk) = (o1, o2); k = tk[0..32]; n = 0
MixKeyAndHash(ikm):  (ck, th, tk) = (o1, o2, o3); MixHash(th); k = tk[0..32]; n = 0
EncryptAndHash(p):   c = k empty ? p : ChaChaPoly(k, nonce(n++), ad = h, p); MixHash(c); return c
DecryptAndHash(c):   symmetric; a tag failure aborts the handshake
Split():             (o1, o2) = HKDF2(ck, empty); return (o1[0..32], o2[0..32])
```

`nonce(n)` is `0x00000000 || u64le(n)`. After the symmetric state is initialised, both sides call
`MixHash(prologue)` with the prologue of §6.3 or §9.3.

### 5.2 Message pattern

`XXpsk3`: `-> e` · `<- e, ee, s, es` · `-> s, se, psk`. Because the pattern carries a PSK, every
`e` token performs `MixHash(e.pub)` **and** `MixKey(e.pub)`.

| Message | Writer | Tokens and operations | Size with empty payload |
| --- | --- | --- | --- |
| 1 (client → daemon) | client | `e`: send `e_c.pub`, MixHash, MixKey · payload: EncryptAndHash | 32 + 16 = 48 |
| 2 (daemon → client) | daemon | `e`: send `e_d.pub`, MixHash, MixKey · `ee`: MixKey(DH(e, re)) · `s`: send EncryptAndHash(`s_d.pub`) (48) · `es`: daemon MixKey(DH(s, re)), client MixKey(DH(e, rs)) · payload: EncryptAndHash | 32 + 48 + 16 = 96 |
| 3 (client → daemon) | client | `s`: send EncryptAndHash(`s_c.pub`) (48) · `se`: client MixKey(DH(s, re)), daemon MixKey(DH(e, rs)) · `psk`: MixKeyAndHash(psk) · payload: EncryptAndHash | 48 + 16 = 64 |

In production every payload is empty. A receiver of message 1 or message 2 MUST refuse a
non-empty payload. The client's and daemon's static X25519 keys are fresh per process or per
attempt and are not pinned; Noise does not authenticate the daemon (the response proof does,
§6.8, §9.6). The daemon MUST refuse a completed handshake that carries no initiator static key.

DH is RFC 7748 X25519 on the 32 received bytes (the top bit of the u-coordinate is ignored, the
scalar clamped). Neither side checks for a low-order public key or an all-zero shared secret: an
all-zero DH output is mixed like any other. Honest peers never produce one. An implementation
whose library refuses an all-zero output (as `@noble/curves` `x25519.getSharedSecret` does) ends
only that handshake, which interoperates with every honest peer.

### 5.3 Checkpoint after message 2

Source: `packages/merkur-e2e/src/lib.rs::AwaitingNoisePsk::new`

After the client reads message 2 and after the daemon writes it, both hold the same state, in
which `ee` and `es` have entered `ck` and the PSK has not. The **checkpoint** is:

```text
checkpoint.hash          = h                       (64 bytes)
(checkpoint.c1, .c2)     = Split() at this point   (32 bytes each; does not modify state)
```

The checkpoint values are role-independent and never leave the implementation. They feed only
the secondary-secret binding (§6.10). The PSK of message 3 is installed only after the checkpoint
is taken.

### 5.4 Transport keys and handshake hash

After message 3, `(k1, k2) = Split()`. The client seals with `k1` and opens with `k2`; the daemon
seals with `k2` and opens with `k1`. The final `h` is the **handshake hash**, 64 bytes, used as the
content-domain epoch (§10) and the flow-domain epoch (§13).

Vector `noise-xxpsk3.json`: static and ephemeral private keys are given; the PSK is fixed and known
from the start; `prologue_hex` is `derive_prologue("vector-session", "vector-daemon", 0x42 × 64)`
(§6.3); payloads are empty except message 3, whose payload is `"ok"`; `initiator_remote_static_hex`
is the daemon's static public key as the client sees it, and `responder_remote_static_hex` the
client's. The transport sections are §7's records under `k1` (initiator to responder) and `k2`.

## 6. Genesis Bootstrap

Source: `packages/merkur-client/src/auth.rs` (client), `apps/daemon/dataplane/src/session/auth_flow.rs::handle_session_auth`,
`finish_identity_signature` (daemon), `packages/merkur-e2e/src/hybrid.rs`

### 6.1 Inputs

From issuance, the client holds: the capability `token` (§4), `session_id`, the daemon's
`daemon_id`, its ML-DSA-87 and P-256 public keys, the user-root daemon binding, and its own
`browser_node_id`. Before issuance it generated `client_nonce` (32 random bytes) and a one-use
ML-KEM-1024 key pair from 64 random bytes, and gave `client_nonce` and `ek` to the server, which
signed `q` over them. The daemon received the same `(user, delegation, session_id, client_nonce,
ek)` tuple over its authenticated control link before the client's flight arrives.

The client MUST verify, before building flight 1, that the issuance's daemon binding (§6.4) is
exactly the payload below and that its `signature` verifies under the client's root public key
with ctx `merkur-daemon-binding` over the `JSON.stringify` of that payload:

| Field | Expected value, from |
| --- | --- |
| `userId` | The client's own certificate's `userId` |
| `rootKeyCommitment` | The client's own certificate's `rootKeyCommitment` |
| `daemonId` | The issuance's `daemonId` |
| `daemonIdentityKeyCommitment` | base64url of `k` recomputed from the issuance's ML-DSA-87 and P-256 public keys (§2.4) |
| `serverOrigin` | The client's own configured server origin |
| `linkClaimId`, `issuedAt` | The binding object itself (no external expectation) |

Every field is compared as the canonical serialization: the binding's payload re-serialized MUST
equal the expected payload's serialization byte for byte.

### 6.2 Request preamble

Source: `packages/merkur-e2e/src/hybrid.rs::build_session_request_transcript`

```text
P = T("merkur-session/request";
      DH("merkur-session/token-digest", ascii(token)),   // field 1, 64 bytes
      utf8(session_id),                                  // field 2, non-empty
      utf8(browser_node_id),                             // field 3, non-empty
      utf8(daemon_id),                                   // field 4, non-empty
      client_nonce,                                      // field 5, 32 bytes
      ek)                                                // field 6, 1568 bytes
```

`token` is the complete capability string, segment, dot and signature. `browser_node_id` is the
client's node id; the daemon uses the id under which the edge delivered the flight.

### 6.3 Prologue

Source: `packages/merkur-e2e/src/lib.rs::derive_prologue`

| Offset | Length | Field |
| --- | --- | --- |
| 0 | 19 | `"merkur-transport-pq"` |
| 19 | 8 | `u64be(len(session_id))` |
| 27 | `len(session_id)` | `utf8(session_id)` |
| … | 8 | `u64be(len(daemon_id))` |
| … | `len(daemon_id)` | `utf8(daemon_id)` |
| … | 64 | `SHA512(P)` — the plain digest of the preamble, without message 1 |

The prologue binds the preamble, never the bound request, because message 1 is written under it.

### 6.4 Delegation certificate and daemon binding

Source: `packages/merkur-authorization/src/records.rs` (`DelegationCertificate`, `DaemonBindingPayload`)

The `delegation_certificate` object has exactly these keys in this order:

```text
{"userId","rootKeyCommitment","delegationId","delegatePublicKey","scopes","serverOrigin",
 "rootEpoch","issuedAt","expiresAt","signature"}
```

`rootKeyCommitment` is base64url of `SHA512("merkur-user-root-key\0" || rootPublicKey)`;
`delegatePublicKey` is base64url of a 2592-byte ML-DSA-87 key; `scopes` is exactly
`["terminal-session","session-revoke"]`; `expiresAt − issuedAt = 2 592 000 000`; `signature` is
base64url of the root's ML-DSA-87 signature, ctx `merkur-browser-delegation`, over the
`JSON.stringify` of the first nine keys. The **canonical certificate JSON** is `JSON.stringify` of
all ten keys in the order above with no whitespace; it is what the proof digests below hash.

The daemon binding object carries `{"userId","rootKeyCommitment","daemonId",
"daemonIdentityKeyCommitment","serverOrigin","linkClaimId","issuedAt","signature"}`; its payload,
signed by the root under `merkur-daemon-binding`, is the `JSON.stringify` of the first seven in
that order.

Field rules for both records:

| Field | JSON type and rule |
| --- | --- |
| `userId`, `delegationId`, `daemonId`, `linkClaimId` | String, 1–128 bytes of `[A-Za-z0-9_-]` |
| `rootKeyCommitment`, `daemonIdentityKeyCommitment` | String, canonical base64url of 64 bytes |
| `delegatePublicKey` | String, canonical base64url of 2592 bytes |
| `signature` | String, canonical base64url of 4627 bytes |
| `scopes` | Array of exactly the two strings above, in that order |
| `serverOrigin` | String ≤ 2048 bytes: `https://` + host + optional `:port`, no path or trailing slash. The host is lowercase `[a-z0-9._-]`, a canonical dotted-quad IPv4 address, or a bracketed IPv6 address in WHATWG serialization; a last label that is numeric or `0x…` must be a canonical IPv4 address. A port is decimal, no leading zero, ≤ 65535, and never the scheme default. `http://` is allowed only for the hosts `localhost`, `127.0.0.1` and `[::1]` |
| `rootEpoch` | Integer, `1 ≤ x ≤ 2^53 − 1` |
| `issuedAt`, `expiresAt` | Integer ms since the Unix epoch, `≤ 2^53 − 1` |

A receiver of a certificate inside `session_auth` or `session_renew` does not require the wire key
order: it parses the object (refusing unknown, missing and duplicate keys), then re-serializes it
in the canonical order above for every digest and signature. A sender SHOULD send canonical order.

### 6.5 Message 1, bound request and delegate proof

Source: `packages/merkur-e2e/src/hybrid.rs::bind_session_request_msg1`,
`build_session_delegation_proof_transcript`, `compute_session_delegation_authorization_digest`

1. The client generates a fresh X25519 static key, initialises Noise as initiator with the
   prologue of §6.3 and writes message 1 with an empty payload (48 bytes).
2. `R = P || u64be(7) || u64be(len(msg1)) || msg1` (§1.2).
3. The delegate proof:

```text
proof = "merkur-session-delegation-proof\0" || u64be(len(R)) || R || SHA512(canonical certificate JSON)
```

4. The delegate signs `proof` with ML-DSA-87, ctx `merkur-session-delegation`, giving
   `delegation_signature` (4627 bytes). The client SHOULD verify its own signature under
   `delegatePublicKey` before sending.
5. The authorization digest bound into the response:

```text
A = SHA512("merkur-session-delegation-authorization\0" || u64be(len(proof)) || proof || SHA512(delegation_signature))
```

### 6.6 Flight 1: `session_auth`

`{"type":"session_auth","session_token":token,"session_id":…,"client_nonce":b64(client_nonce),
"encapsulation_key":b64(ek),"delegation_certificate":{…},"delegation_signature":b64(sig),
"noise_msg1":b64(msg1)}`.

### 6.7 Response transcript

Source: `packages/merkur-e2e/src/hybrid.rs::build_session_response_transcript`

The daemon (after the checks of §12.2) encapsulates to `ek` with 32 fresh random bytes, draws a
32-byte `daemon_nonce`, reads `next_expected_input_seq` (`u32`, ≥ 1), runs the Noise responder
over message 1 and writes message 2 with an empty payload, then builds:

```text
S = T("merkur-session/response";
      DH("merkur-session/request-digest", R),   // field 1, 64 — R is the bound request
      A,                                        // field 2, 64
      daemon_nonce,                             // field 3, 32
      ct,                                       // field 4, 1568
      u32be(next_expected_input_seq),           // field 5, 4
      msg2)                                     // field 6, non-empty (96)
```

Field 6 is the exact message 2 the daemon sends; the signatures therefore bind the responder's
ephemeral and encrypted static key.

### 6.8 Daemon signatures and flight 2

```text
daemon_signature = ML-DSA-87 sign(S), ctx "merkur-session-ready"
p256_signature   = ECDSA-P256 over SHA256("merkur-session-ready" || u64le(len(S)) || S), low-S, r||s
```

Flight 2 is `session_ready` with `daemon_nonce`, `ciphertext = ct`, `next_expected_input_seq`,
both signatures and `noise_msg2`. The client rebuilds `S` from its own `R`, its own `A` and the
received fields; it never accepts a transcript from the wire.

### 6.9 Bootstrap combiner

Source: `packages/merkur-e2e/src/hybrid.rs::derive_session_secrets`, `expand_session_secrets`

```text
salt = SHA512("merkur-session/kdf-salt" || 0x00 || u64be(len(S)) || S || u64be(4627) || daemon_signature)
PRK  = Extract(salt, ss)                                    // ss: the 32-byte ML-KEM shared secret
B    = Expand(PRK, "merkur-session/noise-psk", 32)          // B[0..32]   Noise PSK
    || Expand(PRK, "merkur-session/direct-upgrade", 32)     // B[32..64]  pre-checkpoint seed
    || Expand(PRK, "merkur-session/rebind", 64)             // B[64..128] pre-checkpoint seed
```

Only the ML-DSA signature enters the salt; the P-256 signature does not. `B[0..32]` is the final
Noise PSK. `B[32..128]` are not usable until §6.10.

### 6.10 Checkpoint binding (secondary secrets)

Source: `packages/merkur-e2e/src/hybrid.rs::SessionBootstrapSecrets::bind_noise`

With the checkpoint of §5.3 taken after message 2:

```text
salt2 = SHA512("merkur-session/secondary-salt\0" || checkpoint.hash || u64be(len(S)) || S)
ikm2  = B[32..128] || checkpoint.c1 || checkpoint.c2          // 96 + 32 + 32 = 160 bytes
PRK2  = Extract(salt2, ikm2)
direct_upgrade_secret = Expand(PRK2, "merkur-session/hybrid-direct-upgrade", 32)
RS_0                  = Expand(PRK2, "merkur-session/hybrid-rebind-secret", 64)
```

The session secrets are `noise_psk = B[0..32]`, `direct_upgrade_secret` and `RS_0`. Neither
`B[32..128]` nor the checkpoint may be used for anything else.

### 6.11 Message 3, lineage and the final MAC

Source: `packages/merkur-e2e/src/rebind_keeper.rs::genesis_final_mac`,
`packages/merkur-e2e/src/rebind_commit.rs::compute_rebind_final_mac`,
`packages/merkur-e2e/src/rebind.rs::compute_rebind_lineage_digest`

```text
lineage = DH("merkur-rebind/lineage", S)
F(attempt, msg3) = T("merkur-rebind-final"; attempt(64), msg3)
noise_final.mac  = MAC(RS_0, "merkur-rebind-final/mac\0", F(lineage, msg3))
```

The client installs `noise_psk` at slot 3, writes message 3 with an empty payload, splits
(§5.4), and sends `{"type":"noise_final","data":b64(msg3),"mac":b64(mac)}`. The lineage digest is
fixed for the life of the session; every rebind and renewal transcript binds it.

## 7. Transport Records

Source: `packages/merkur-e2e/src/lib.rs::NoiseTransport` (`seal_framed_into`, `open_framed_into`,
`lane_nonce`, `ReplayWindow`)

### 7.1 Lanes and nonces

Each lane `L ∈ {0..4}` (§3.1) has two sub-lanes, stream (`d = 0`) and datagram (`d = 1`). Each of
the ten (lane, sub-lane) pairs has its own send counter per direction, starting at 0 when the
transport is installed, and its own replay window.

```text
laneId = 2·L + d                              // 0..9
n      = (laneId << 56) | counter             // counter: 0 ≤ counter ≤ 2^40 − 1
nonce  = 0x00000000 || u64le(n)               // byte 11 of the nonce is laneId
```

Example: lane 2 (displayDatagram) datagram, counter 0: `laneId = 5`, nonce
`00000000 0000000000000005`.

### 7.2 Record layout

| Offset | Length | Field |
| --- | --- | --- |
| 0 | 5 | `counter`, the low 40 bits of the counter, big-endian |
| 5 | `len(p)` | ChaCha20-Poly1305 ciphertext of plaintext `p` under the direction key and `nonce(n)` |
| 5 + `len(p)` | 16 | Poly1305 tag |

The AAD is empty. Streams and datagrams use the identical layout, except the short datagrams of
§7.5. A record is exactly `len(p) + 21` bytes. Limits: `21 ≤ len(record) ≤ 8 388 608` (8 MiB, counter and tag included), so
`len(p) ≤ 8 388 587`; empty plaintexts are valid.

### 7.3 Sending

A sender MUST check the lane and the size before taking a counter; a refused seal MUST NOT
consume a counter. It then reads the sub-lane's counter `c`; if `c > 2^40 − 1` it MUST refuse to
seal (the lane is exhausted, and the session must be replaced by a rebind or a new genesis). It
seals under `nonce(n)`, writes `c` in 5 bytes (a short datagram, §7.5, writes 7 bits of it), and sets the counter to `c + 1`. Counters never
wrap.

### 7.4 Receiving and replay window

A receiver keeps, per (lane, sub-lane), the highest accepted counter `H`, a bitmap of the
`W = 1024` counters `H, H−1, …, H−1023`, and whether any record has been accepted.

1. Refuse (`Auth`) if the lane is invalid or `len(record) ∉ [21, 8 388 608]`.
2. Read `c` from bytes 0..5.
3. Refuse (`Replay`) unless: nothing has been accepted yet, or `c > H`, or `H − c < W` and bit
   `H − c` is clear.
4. Decrypt with the opposite direction key under `nonce(n)` built from this lane, this sub-lane
   and `c`. A tag failure is `Auth`.
5. Only on success: if `c > H`, shift the bitmap by `c − H` (clearing it when `c − H ≥ W`), set
   `H = c` and mark bit 0; otherwise mark bit `H − c`.

`Replay` and `Auth` both drop the record; neither changes any state, and plaintext is never
delivered from a failed open. Reordering and duplicates are expected (a channel can fan over the
edge and a direct path at once). `W` is a local policy, with one floor: §7.5 depends on
`W ≥ 1024`.

Vector `noise-xxpsk3.json`: `initiator_to_responder.stream` is lane 1 (ctrl), counters 0..2 under
`k1`; `.datagram` is lane 2 datagram under `k1`; `responder_to_initiator.stream` is lane 0 (pty)
and `.datagram` lane 4 (displayAck) datagram, both under `k2`. A second open of the first
initiator datagram is a `Replay`.

### 7.5 Short datagrams

Source: `packages/merkur-e2e/src/lib.rs::NoiseTransport` (`seal_short_into`, `open_short_into`,
`short_datagram_holds`, `short_candidates`)

A datagram of lane 2 from the daemon, or of lane 4 from the client, may leave out its channel and
all but 7 bits of its counter:

| Offset | Length | Field |
| --- | --- | --- |
| 0 | 1 | `f = 0x80 \| (c mod 128)` |
| 1 | `len(p)` | ciphertext of `p` under the direction key and `nonce(n)`, as in §7.2 |
| 1 + `len(p)` | 16 | Poly1305 tag |

The AAD is the one byte `f`; the nonce is built from the whole 40-bit counter `c`. Short and whole
datagrams of a sub-lane draw from its one counter and share its replay window, so no two seals use
one nonce whichever form they take. The tag covers `f`, so neither form reads as the other: their
plaintexts differ, a whole one holding the message itself and a short one the coding of
`packages/merkur-codec/src/link.rs` (from the daemon) or `packages/merkur-codec/src/link_up.rs` (from the
client).

**Sending.** Let `A` be the newest counter of this sub-lane the sender knows the receiver opened,
from an authenticated message of this Noise session: for lane 2 a display ACK that reports the
datagram received itself, for lane 4 the counter stated in the display header. Let `a = A + 1`, or
0 when there is none. The sender MUST use the short form only when `c < a + 96`, and otherwise
sends the whole form. A refused short seal MUST NOT consume a counter.

**Receiving.** Let `h = H + 1`, or 0 when nothing was accepted. The candidates are the counters
congruent to `f mod 128` from `h + 95` down to `max(0, h − 1024)`, skipping each one already
accepted. The receiver tries them highest first and takes the first whose tag holds; that counter
is `c`, and step 5 of §7.4 follows. There are at most nine. When none holds the
datagram is dropped and no state changes: as `Replay` if every candidate was already accepted, as
`Auth` if none was, and otherwise as `Unmatched`, which is what a duplicate comes to when it was
overtaken by 32 or more, or when a counter 128 or a multiple of it below was lost. Because `H ≥ A`
at any receiver the sender's rule holds for,
`c` is always a candidate if the replay window admits it, and the first one tried unless the
datagram was overtaken by 32 or more. A short datagram shorter than 17 bytes, one on a stream, and
one on any other lane MUST be refused.

## 8. Direct WebTransport Upgrade

Source: `packages/merkur-wire/src/signaling.rs::webtransport_upgrade_proof_payload`,
`apps/daemon/dataplane/src/wt_upgrade.rs`, `apps/daemon/dataplane/src/session/wt_upgrade_flow.rs`,
`packages/merkur-client/src/session/direct.rs::on_direct_control`

A direct WebTransport attachment reuses the established Noise transport; it derives no keys. It
is admitted by a proof under `direct_upgrade_secret` (32 bytes, the current generation's: §6.10 at
genesis, §9.8 after each committed rebind). In the payload, `session_id` is the peer's session id
(§3.4), `browser_node_id` the client's node id and `daemon_id` the daemon's id. The proof function
itself takes any UTF-8 strings; the committed vector uses a `signal_session_id` outside the id
alphabet only to exercise it. All three legs travel on the direct attachment's
`ctrl` durable stream (`0x02`) **in the clear**, as stream bodies:

1. Client: `{"type":"webtransport_upgrade_init","browser_node_id":…}`.
2. Daemon: `{"type":"webtransport_upgrade_challenge","nonce_hex":…,"temp_peer_id":…}`, where
   `nonce_hex` is 32 fresh random bytes in lowercase hex and `temp_peer_id` is
   `wt-pending-<decimal u64>` naming this attachment.
3. Client:

```text
payload   = "merkur-webtransport-upgrade-proof" || "\n" || nonce_hex || "\n" || session_id
            || "\n" || browser_node_id || "\n" || daemon_id || "\n" || temp_peer_id
proof     = HMAC(direct_upgrade_secret, ascii(payload))           // 64 bytes
proof_hex = lowercase hex of proof                                // 128 characters
```

   sent as `{"type":"webtransport_upgrade_proof","proof_hex":…}`. There is no trailing newline.
   The newline joining is not injective for ids that contain a newline, and none relies on it:
   the key belongs to one lineage's generation, whose session, browser and daemon ids are fixed,
   and the daemon fills the remaining fields with its own fresh fixed-format nonce and
   connection id.
4. Daemon: on success, the four bytes `0x14 0x00 0x00 0x00` (message type
   `WEBTRANSPORT_UPGRADE_ACK` with a zero 24-bit length), in the clear. On failure it may send
   `{"type":"webtransport_upgrade_rejected","reason":…}`; the client treats anything other than the
   exact ack as failure.

Vector `session-auth.json` `webtransport_upgrade`: `payload_utf8` is the payload above and
`proof_hex` its HMAC under `upgrade_secret_hex`.

A direct attachment may carry a rebind before its upgrade (§9.10). The daemon then sends the
challenge (leg 2) unprompted, right behind its `session_rebound`, and binds it to the successor
generation `n + 1`. The client answers it (leg 3) behind its `rebind_final` and reconcile query,
under the successor's `direct_upgrade_secret'`; the daemon reads the proof only after the final, so
the attachment is admitted (leg 4) only once that successor committed.

### 8.1 Traversal key and direct-path notices

Source: `packages/merkur-e2e/src/traversal.rs::TraversalKey`,
`packages/merkur-wire/src/traversal.rs::ClientSignal::direct_transcript`,
`apps/daemon/dataplane/src/webtransport/native_traversal.rs::client_notice_proven`

Signals that steer the direct path are MACed under a traversal key derived from the current
`direct_upgrade_secret` and the session id (§3.4):

```text
TK              = HKDF-SHA-512(salt = "merkur-traversal/root\0", ikm = direct_upgrade_secret,
                               info = utf8(session_id), L = 32)
tag(dir, T)     = HMAC(TK, dir_label || T)
dir_label       = "merkur-traversal/client\0" (client → daemon) | "merkur-traversal/daemon\0" (daemon → client)
```

The two client notices and their transcripts:

| Message | Transcript `T` |
| --- | --- |
| `webtransport_admission_done` | `"merkur-traversal/admission-done\0" \|\| u64be(generation)` |
| `webtransport_direct_lost` | `"merkur-traversal/direct-lost\0" \|\| u64be(len(temp_peer_id)) \|\| ascii(temp_peer_id)` |

`mac = base64url(tag(client, T))`. The daemon acts on either notice only if the peer is
authenticated, holds a `direct_upgrade_secret`, and the tag verifies in constant time; it then
additionally requires, for `admission_done`, that `generation` equals the peer's current manifest
generation, and for `direct_lost`, that `temp_peer_id` names the peer's current direct
attachment. Anything else is silently ignored. A client without an established session sends
neither notice.

## 9. Carrier Rebind

Source: `packages/merkur-e2e/src/rebind.rs`, `rebind_keeper.rs`, `rebind_commit.rs`;
`packages/merkur-client/src/rebind.rs`, `packages/merkur-client/src/session.rs` (candidate stages);
`apps/daemon/dataplane/src/session/rebind_flow.rs::handle_session_rebind`, `commit_rebind`;
`apps/daemon/dataplane/src/lib.rs::handle_noise_final`;
`apps/daemon/dataplane/src/session/reconcile_flow.rs::reconcile`

A rebind authenticates a successor carrier with the chaining secret instead of the server. It
runs a fresh ML-KEM-1024 exchange and a fresh `XXpsk3` handshake whose PSK chains from `RS_n`.

### 9.1 State

Client keeper: `RS` (64), `counter` (generation, starts at 0), `attempts` (last attempt issued at
this generation, starts at 0), `lineage` (§6.11, constant), and at most one tentative successor
`{RS', counter + 1, attempt_digest}`.

Daemon per peer: `RS`, `counter`, `lineage`, `highest_attempt` (starts at 0), the authorization
epoch (§11), and at most one in-flight attempt `{request_digest, daemon_nonce, ct,
next_expected_input_seq, msg2, successor secrets, pending responder}`.

### 9.2 Request

Source: `build_rebind_request_transcript`

The client increments `attempts` and uses the new value `a` (the first attempt at a generation is
1). It generates a fresh 64-byte ML-KEM seed and uses as `client_nonce` the candidate carrier's
32-byte routing nonce.

```text
Pr = T("merkur-rebind/request";
       utf8(session_id),          // 1
       utf8(browser_node_id),     // 2
       utf8(daemon_id),           // 3
       u64be(counter),            // 4, 8 bytes: the keeper's current generation n
       lineage,                   // 5, 64
       client_nonce,              // 6, 32
       ek,                        // 7, 1568
       u64be(a))                  // 8, 8 bytes
```

### 9.3 Prologue, message 1 and request MAC

```text
prologue = derive_prologue(session_id, daemon_id, SHA512(Pr))       // §6.3 layout
Rr       = Pr || u64be(8) || u64be(len(msg1)) || msg1               // §1.2
mac      = MAC(RS_n, "merkur-rebind/request-mac\0", Rr)
```

The client starts a fresh Noise initiator (fresh static key) under this prologue and writes
message 1 with an empty payload. Flight 1 is `session_rebind` with `rebind_counter = n`,
`attempt = a`, `client_nonce`, `encapsulation_key`, `mac`, `noise_msg1`.

### 9.4 Response and answer MAC

```text
attempt_digest = DH("merkur-rebind/request-digest", Rr)
Sr = T("merkur-rebind/response";
       attempt_digest,                       // 1, 64
       daemon_nonce,                         // 2, 32
       ct,                                   // 3, 1568
       u32be(next_expected_input_seq))       // 4, 4
Ans = T("merkur-rebind/answer"; Sr, msg2)
session_rebound.mac = MAC(RS_n, "merkur-rebind/response-mac\0", Ans)
```

`Sr` precedes message 2 and keys the combiner; `Ans` authenticates message 2 separately, so the
key schedule is not circular. Flight 2 is `session_rebound` with `daemon_nonce`, `ciphertext`,
`next_expected_input_seq`, `mac` and `noise_msg2`.

### 9.5 Refusal

After the request MAC verifies, a policy refusal is sent as `session_rebind_refused`:

```text
refusal_mac = MAC(RS_n, "merkur-rebind-refusal-mac\0", attempt_digest || ascii(reason))
```

The refusal transcript is the plain concatenation shown, not a §1.1 transcript. `reason` is 1–96
bytes of `[a-z0-9_:]`; the daemon sends one of `not_rebinding`, `lineage_expired`,
`generation_budget_exhausted`, `control_link_stale`, `stale_generation`, `forged_generation`, or
`crypto:<stage>` where `<stage>` names the daemon step that failed after the MAC verified:
`identity`, `request_digest`, `nonce`, `encaps_randomness`, `encapsulation`,
`response_transcript`, `combiner`, `prologue_digest`, `responder_prepare`, `hybrid_combiner`,
`psk_install`, `answer_transcript`, `response_mac`. (The stages `request_transcript` and
`msg1_bind` fail before the MAC is checked and are never sent.) A client MUST verify any reason
that passes the charset rule and MUST NOT depend on this list being closed. The client verifies
against its locally retained `Rr`. `lineage_expired` and
`generation_budget_exhausted` are renewable (§11); any other authenticated refusal ends the
lineage and the client returns to genesis.

### 9.6 Rebind combiner and successor secrets

Source: `derive_rebind_secrets`

```text
salt = SHA512("merkur-rebind/kdf-salt" || 0x00 || u64be(len(Sr)) || Sr)
PRK  = Extract(salt, RS_n || ss)                                     // 64 + 32 = 96 bytes
B'   = Expand(PRK, "merkur-session/noise-psk", 32)
    || Expand(PRK, "merkur-session/direct-upgrade", 32)
    || Expand(PRK, "merkur-session/rebind", 64)
```

Then §6.10 with `S := Sr`, `B := B'` and the successor handshake's checkpoint gives
`direct_upgrade_secret'` and `RS_{n+1}`. The successor Noise PSK is `B'[0..32]`.

### 9.7 Final flight

```text
rebind_final.mac = MAC(RS_{n+1}, "merkur-rebind-final/mac\0", F(attempt_digest, msg3))
```

`F` is the §6.11 transcript. The client installs `B'[0..32]`, writes message 3 with an empty
payload, splits, and sends `{"type":"rebind_final","data":b64(msg3),"mac":…}`, followed on the
same proof stream by a reconcile query (§9.9).

### 9.8 Commit

The daemon's commit is the successful read of the successor message 3 (§12.5). In one step it
installs the successor transport, sets `direct_upgrade_secret := direct_upgrade_secret'`,
overwrites `RS := RS_{n+1}`, sets `counter := n + 1` and `highest_attempt := 0`, and retires the
incumbent direct carrier. Input sequence numbers are unchanged across the cut.

### 9.9 Reconcile (commit acknowledgement)

Source: `build_rebind_reconciliation`, `compute_rebind_reconciliation_mac`,
`compute_rebind_reconciliation_response_mac`

The client, holding a tentative successor for attempt digest `D`:

```text
Q = T("merkur-rebind-reconcile/request";
      utf8(session_id), utf8(browser_node_id), utf8(daemon_id),   // 1, 2, 3
      lineage,                                                     // 4, 64
      u64be(n),                                                    // 5, the keeper's current counter
      D,                                                           // 6, 64
      nonce)                                                       // 7, 32 fresh random bytes
mac           = MAC(RS_n,     "merkur-rebind-reconcile/request-mac\0", Q)
successor_mac = MAC(RS_{n+1}, "merkur-rebind-reconcile/request-mac\0", Q)
```

sent as `session_rebind_reconcile` with `rebind_counter = n`, `client_nonce = nonce`,
`attempt_digest = D`. The daemon answers with its current counter `m` (either `n` or `n + 1`):

```text
Z = T("merkur-rebind-reconcile/response"; SHA512(Q), u64be(m))
session_rebind_reconciled.mac = MAC(RS_m, "merkur-rebind-reconcile/response-mac\0", Z)
```

`SHA512(Q)` is a plain digest, not `DH`.

### 9.10 Direct carrier and join

Source: `build_rebind_join`, `compute_rebind_join_mac`, `compute_rebind_joined_mac`;
`apps/daemon/dataplane/src/session/reconcile_flow.rs::join`

A client that adopted a direct attachment on the daemon's own listener dials that endpoint again
beside the edge candidate when it rebinds, and its flights (renewal, reconcile, rebind, final)
ride whichever of the two connects first. On a direct attachment they travel as in §3.2; the
request's `client_nonce` is still the edge candidate's routing nonce, but no edge attests it there,
so the daemon does not compare it. The attachment is bound by the challenge of §8, not by the
nonce. The first record on a direct attachment MUST be a `session_rebind`,
`session_rebind_reconcile` or `session_renew`, answered only after its MAC verifies, or a genesis
`session_auth`. That flight names no browser: it is the one the pending server offer of exactly its
`session_id`, `client_nonce` and `encapsulation_key` was made for, matched before any signature
work (§12.2), and a refusal on a direct attachment is silence. The daemon closes the attachment
unless that first record was answered or, for `session_auth`, accepted for its signed answer.
Flight 3 follows flight 1 on the same attachment, which then runs the ordinary upgrade of §8; the
manifest stays on signaling.

Once a direct carrier commits, the edge candidate becomes signaling by joining the committed
generation `m` on its proof stream:

```text
J = T("merkur-rebind-join/request";
      utf8(session_id), utf8(browser_node_id), utf8(daemon_id),   // 1, 2, 3
      lineage,                                                     // 4, 64
      u64be(m),                                                    // 5
      nonce)                                                       // 6, 32: the candidate's routing nonce
session_rebind_join.mac   = MAC(RS_m, "merkur-rebind-join/request-mac\0", J)
W = T("merkur-rebind-join/response"; SHA512(J))
session_rebind_joined.mac = MAC(RS_m, "merkur-rebind-join/response-mac\0", W)
```

`session_rebind_join` carries `rebind_counter = m` and no nonce. The daemon rebuilds `J` with the
routing nonce the edge forwarded for the candidate the join arrived on, and answers only when that
candidate is an edge candidate and open, the peer is established with no attempt in flight,
`rebind_counter` equals its counter, and the MAC verifies; the answer selects the candidate. An
attempt past its lifetime is still in flight until the daemon's liveness sweep retires it. The
client sends a join once, on its reliable proof stream; one refused leaves the session on the
committed direct path, and the next recovery's candidate brings signaling back. A join captured
on one candidate therefore selects no other, except through the edge, which forwards both
nonces. The client attaches its data lanes only after it verifies `session_rebind_joined`, on
the candidate that carried the join, under `RS_m` against its retained `J`.

### 9.11 State machine (normative)

Client:

- C1. A client MUST keep `RS_n`, `counter` and the incumbent transport unchanged until it verifies
  a `session_rebind_reconciled` for the exact attempt.
- C2. A client MUST verify the whole `session_rebound` (decode, rebuild `Sr` from its own `Rr`
  and the received fields, verify the answer MAC) before it reads message 2 or consumes its
  ML-KEM decapsulation key. An answer that fails leaves the attempt unchanged.
- C3. On a verified answer the client derives the successor and holds `{RS_{n+1}, n + 1, D}` as
  tentative, replacing any earlier tentative successor.
- C4. On a reconciled answer with `rebind_counter = n + 1` whose MAC verifies under `RS_{n+1}`
  (and `client_nonce` equals the query's), the client promotes: `RS := RS_{n+1}`, `counter := n +
  1`, `attempts := 0`, and switches to the successor transport and upgrade secret.
- C5. On a reconciled answer with `rebind_counter = n` whose MAC verifies under `RS_n`, the client
  discards the tentative successor; the daemon has cancelled that attempt.
- C6. Any other answer, refusal or edge signal MUST NOT change keeper state. A tentative successor
  whose final was sent survives the candidate and MUST be reconciled on the next carrier before a
  new attempt is prepared.
- C7. A retransmission of flight 1 MUST resend the identical bytes; a new flight is a new
  attempt with a fresh ML-KEM key, Noise ephemeral and higher `attempt`.

Daemon:

- D1. Checks run in the order of §12.4. Before the request MAC verifies, every refusal is silent.
- D2. `rebind_counter` MUST equal `counter` exactly: lower is `stale_generation`, higher is
  `forged_generation` (both authenticated refusals).
- D3. A request whose `attempt_digest` equals the in-flight attempt's is a retransmission and
  MUST be answered with the identical stored `daemon_nonce`, `ct`, `next_expected_input_seq` and
  `msg2` (recomputing the MAC), with no new ML-KEM work and no new responder.
- D4. Any other request MUST name `attempt > highest_attempt`, else it is dropped silently.
  `highest_attempt := attempt` is set before the answer is computed, so an attempt whose answer
  then fails with `crypto:<stage>` still spends its number. Only a fully computed answer replaces
  the in-flight attempt and its pending responder; a failure leaves the previous attempt intact.
- D5. A valid MAC alone MUST NOT consume `RS_n`. Only §9.8 consumes it.
- D6. An in-flight attempt expires after `2 × 3000 + 2000 = 8000 ms`; expiry discards its
  responder and successor secrets and leaves `RS_n` and `counter` unchanged.
- D7. Reconcile is answered only for an established peer (§12.9). Reconcile under the predecessor (`rebind_counter = counter`, `mac` verifies) cancels the
  in-flight attempt only if its digest equals `attempt_digest` (or none is in flight), then
  answers with `m = counter`. Reconcile under the successor (`counter = rebind_counter + 1`,
  `successor_mac` verifies) answers with `m = counter`. Anything else is silent.
- D8. Admission bounds, checked after the MAC verifies, in this order (authenticated refusals):
  the peer is established, i.e. its genesis `noise_final` was accepted (`not_rebinding`); the
  control link is fresh (`control_link_stale`); the authorization epoch has not expired
  (`lineage_expired`); and `counter − generation_base < 8` (`generation_budget_exhausted`).
- D9. When a proven `rebind_final` arrives, the daemon re-checks that the control link is fresh
  and the epoch has not expired. If either fails, it drops the final, discards the in-flight
  attempt and its pending responder, and keeps the incumbent; nothing is sent. The client then
  learns the outcome through reconcile (C5).

Vector `session-auth.json` `rebind`: `request_transcript_hex` is `Pr` (with the ML-KEM key from
`ml_kem_keygen_seed_hex`); `bound_request_transcript_hex` is `Rr` for the 4-byte stand-in
`noise_msg1_hex`; `request_mac_hex` is §9.3; `ciphertext_hex` is the encapsulation with
`m = ml_kem_encaps_random_hex`; `response_transcript_hex` is `Sr`; `response_mac_hex` is §9.4 with
the stand-in `noise_msg2_hex`; `prologue_digest_hex` is `SHA512(Pr)`; `successor_secrets_hex` is
`B'` of §9.6, **before** the checkpoint binding.

## 10. Content Transfer

Source: `packages/merkur-e2e/src/content.rs`

Finite content (graphics tiles and manifests) rides channel `0x07` finite streams (§3.2), keyed
independently of the transport lanes.

### 10.1 Keys

With `epoch` the 64-byte handshake hash (§5.4) and `(k1, k2)` the Split keys:

| Side | Send split key | Send direction byte | Receive split key | Receive direction byte |
| --- | --- | --- | --- | --- |
| Client (initiator) | `k1` | 0 | `k2` | 1 |
| Daemon (responder) | `k2` | 1 | `k1` | 0 |

```text
seed(key, dir)    = HKDF-SHA-512(salt = epoch, ikm = key, info = "merkur.content.direction\0" || u8(dir), L = 64)
K_t(seed, t)      = Expand(prk = seed, info = "merkur.content.transfer\0" || u64be(t), L = 32)
```

Each direction numbers transfers `t = 1, 2, …`; `t = 0` is invalid. A transfer key seals one
range once.

### 10.2 Descriptor (84 bytes)

| Offset | Length | Field |
| --- | --- | --- |
| 0 | 8 | `request` `u64be`, non-zero |
| 8 | 32 | `source` |
| 40 | 32 | `object` |
| 72 | 4 | `object_bytes` `u32be`, `1 ≤ x ≤ 8 388 608` |
| 76 | 4 | `first` chunk `u32be` |
| 80 | 4 | `count` `u32be`, `≥ 1`, `first + count ≤ ⌈object_bytes / 16384⌉` |

Chunk size is 16384 bytes; chunk `i` of the range has length
`min(16384, object_bytes − (first + i)·16384)`.

### 10.3 Header and chunks

```text
header_aad = "merkur.content.descriptor\0" || epoch(64) || u8(dir) || u64be(t)
header     = u64be(t) || ChaChaPoly(K_t, nonce(0), header_aad, descriptor)        // 8 + 84 + 16 = 108
chunk_aad  = "merkur.content.chunk\0" || epoch || u8(dir) || u64be(t) || descriptor(84)
             || u32be(i) || u32be(chunk_len)
chunk_i    = u32be(i) || ChaChaPoly(K_t, nonce(i + 1), chunk_aad, chunk_plaintext)  // chunk_len + 20
```

`nonce(·)` is the Noise encoding of §2. `dir` is the sender's direction byte. The finite stream's
`total` is `108 + Σ(chunk_len_i + 20)`.

`i` is the chunk's ordinal **within the range**, `0 ≤ i < count`; the chunk covers object chunk
`first + i`. Each chunk record MUST be exactly `chunk_len(i) + 20` bytes; a record for an `i`
already received is opened and reported as a duplicate.

### 10.4 Receiver admission

Source: `packages/merkur-e2e/src/content/requests.rs::ContentRequests`,
`packages/merkur-e2e/src/content.rs::content_receiver`

Before it sends a request on `ctrl`, the receiver registers what it expects, in one of two forms:

| Form | Registered values | A descriptor matches when |
| --- | --- | --- |
| Whole object (`content_expect_whole`) | `request` (non-zero), `source` (32), `max_bytes` (`1 ≤ x ≤ 8 388 608`) | `request` and `source` are equal, `object_bytes ≤ max_bytes`, `first = 0`, and `count = ⌈object_bytes / 16384⌉`; `object` is learned from the descriptor |
| Exact range (`content_expect_range`) | A full 84-byte descriptor (resuming a known object) | The descriptor is byte-for-byte equal |

The table holds at most 32 expectations. Within one epoch, each newly registered `request` MUST be
strictly greater than every `request` registered before it; a lower or equal one is refused. A
consumed or cancelled expectation therefore can never be registered again.

On a header, in order: refuse a header that is not 108 bytes or names `t = 0`; open it under the
receive key with `dir` = the sender's byte (failure: `Auth`); require exactly 84 bytes of
plaintext that decode to a valid descriptor; refuse `t` if the per-direction transfer replay
window has seen it (a 1024-slot window, the §7.4 algorithm over `t`); refuse if no registered
expectation matches; refuse if 32 transfers are already admitted in this direction (`Capacity`);
then consume the matching expectation, mark `t` in the window, and admit. A refusal at any step
consumes nothing. Each side may hold at most 32 live transfers per direction.

Vector `content-transfer.json`: `i2r_split_hex` and `r2i_split_hex` stand for `k1` and `k2`;
`epoch_hex` is the epoch; both directions send transfer `t = 1` with the given descriptor
(`request = 17`, one chunk of 37 bytes) and plaintext.

## 11. Authorization Renewal

Source: `packages/merkur-e2e/src/renewal.rs`, `apps/daemon/dataplane/src/session/renewal_flow.rs`,
`apps/daemon/dataplane/src/session/authorization_epoch.rs`

Renewal extends the lineage's authorization epoch without a key cut. The client draws a fresh
32-byte `nonce` and builds:

```text
I    = T("merkur-session-renewal/intent"; utf8(session_id), utf8(browser_node_id), utf8(daemon_id), lineage, nonce)
q    = SHA512("merkur-session-renewal/commitment\0" || I)      // the new capability's q
```

The server signs a capability (§4) with this `q`. Then:

```text
Pv   = T("merkur-session-renewal/delegation"; I, ascii(capability_token), SHA512(canonical certificate JSON))
sig  = ML-DSA-87 sign(Pv), ctx "merkur-session-delegation"          // 4627 bytes
Rq   = T("merkur-session-renewal/request"; Pv, sig, u64be(counter_n))
mac  = MAC(RS_n, "merkur-session-renewal/request-mac\0", Rq)
```

Flight: `session_renew` with `session_id`, `browser_node_id`, `rebind_counter = n`,
`client_nonce = nonce`, `session_token`, `delegation_certificate`, `delegation_signature = sig`,
`mac`. The answer:

```text
Rs   = T("merkur-session-renewal/response"; SHA512(Rq), u8(accepted ? 1 : 0), u64be(expires_at_ms), u64be(generation_base))
session_renewed.mac = MAC(RS_n, "merkur-session-renewal/response-mac\0", Rs)
```

A refusal has `accepted = false`, `expires_at_ms = 0`, `generation_base = 0`; any other refusal
encoding is invalid.

The daemon is silent unless the peer is established, `session_id` and `browser_node_id` match it,
the request MAC verifies under its current `RS`, and `rebind_counter = counter`. Otherwise it
answers, accepting only if all of:

1. The control link is fresh.
2. The capability validates as in §12.2 step 3, with `s` the peer's session id, `b` the peer id,
   `u` the enrolled user and `g` the **same delegation id that authenticated the session**; its
   `k` equals the daemon's own and its `q` equals the renewal commitment of `I`.
3. The certificate validates as in §12.2 step 4 for that same delegation id (tombstones
   included), and `sig` verifies over `Pv` under its `delegatePublicKey`.
4. The epoch rule below admits it.

The authorization epoch holds `expires_at_ms`, `generation_base`, a grant expiry `G` and the
commitment `q` that installed it. At genesis `expires_at_ms = G = min(capability e, certificate
expiresAt)`, `generation_base = 0`, `q` = the genesis request commitment. For a renewal with
capability expiry `e'`, commitment `q'` and certificate expiry `x`:

- if `now ≥ min(e', x)`: refuse;
- else if `e' = G` and `q' = q` (the same capability again): accept, acknowledging the current
  epoch unchanged, unless it has expired;
- else if `e' ≤ G`: refuse;
- else install a new epoch: `expires_at_ms = min(e', x)`, `G = e'`, `q = q'`,
  `generation_base = counter`.

A renewal capability's `q` is not claimed in the one-use cache of §12.2 step 7; replaying it is
the acknowledgement case above. The epoch is enforced on both the wall clock and a monotonic
deadline set from `expires_at_ms − now` when it is installed; the cryptographic `counter` never
resets.

## 12. Verification Checklist

Every check below MUST pass, in the order listed. A failure drops the message without changing
any state unless the failure behaviour says otherwise. Byte comparisons of secrets, MACs and the
offered tuple are constant-time.

### 12.1 Any signaling message (both sides)

1. Parse as JSON of a known `type` with exactly its fields and types (§3.3). Failure: drop.
2. Decode every byte field as canonical base64url of its exact size (§1.5). Failure: drop.
3. Check every bound in §3.3. Failure: drop.

### 12.2 Daemon receiving `session_auth`

Failure at any step: send `{"type":"auth_failed","reason":"session_rejected"}` and keep no state
from the attempt. On a direct attachment (§9.10) a failure sends nothing and the attachment closes.

1. The daemon holds a server offer for this peer, and `session_id`, `client_nonce` and
   `encapsulation_key` equal the offer's tuple. On a direct attachment the peer is the one whose
   offer holds that exact tuple, and none means no peer.
2. Build `P` (§6.2) with the delivering peer id as `browser_node_id` and its own `daemon_id`;
   decode `noise_msg1`; build `R` (§1.2).
3. Validate the capability: `len(token) ≤ 8192`; the token splits on `.` into exactly two
   non-empty parts; the segment is canonical base64url; the payload is canonical (re-serializing
   per §4 gives identical bytes); every id is in the id alphabet; `k`, `q` decode to 64 bytes;
   `0 < e − iat ≤ 300 000`; `d` equals its own daemon id; `s` equals `session_id`; `u` and `g`
   equal the offer's user and delegation; `b` equals the peer id; `iat ≤ now + 30 000`;
   `now < e`; the ML-DSA-87 signature (4627 bytes, canonical base64url) verifies over the segment's
   ASCII bytes under the server key with ctx `merkur-session-authorization`.
4. Validate the certificate (§6.4): shape, scopes and exact 30-day lifetime; then
   `issuedAt ≤ now + 30 000`; `now < expiresAt`; `userId` equals the enrolled user and the offer's
   user; `delegationId` equals the offer's; `serverOrigin` and `rootEpoch` equal the enrolled
   values; `rootKeyCommitment` equals the enrolled root commitment; the delegation is not under a
   live revocation tombstone; then the root signature under ctx `merkur-browser-delegation`.
5. Build `proof` from `R` and the canonical certificate JSON; verify `delegation_signature` under
   `delegatePublicKey`, ctx `merkur-session-delegation`; compute `A`.
6. Recompute `q` from `client_nonce` and `ek`; require it to equal the capability's `q` and the
   capability's `k` to equal the daemon's own `k`.
7. Claim `q` in the one-use replay cache (retained for 330 000 ms); a seen `q` fails.
8. Encapsulate to `ek` (the ML-KEM key check must pass) with fresh randomness; draw `daemon_nonce`.
9. Start the Noise responder under the prologue of §6.3; read message 1 (payload MUST be empty);
   write message 2 with an empty payload.
10. Build `S`, sign both signatures, run §6.9 and §6.10, install the PSK, open a lineage with
    `RS_0`, `counter = 0`, `lineage = DH("merkur-rebind/lineage", S)`, send `session_ready`.

### 12.3 Client receiving `session_ready`

Failure in steps 1–3: drop the message and keep waiting (the edge is unauthenticated); the attempt
stays usable. Failure in steps 4–7: the attempt fails.

1. The message is a valid `session_ready`; `next_expected_input_seq ≤ 2^32 − 1`.
2. Rebuild `S` from the client's own `R`, its own `A` and the received `daemon_nonce`, `ct`,
   `next_expected_input_seq` and `noise_msg2` (§6.7).
3. Verify `p256_signature` (low-S, §2.3) and then `daemon_signature`, both over `S` with ctx
   `merkur-session-ready`, under the daemon keys the root binding authenticated. Both MUST verify.
4. Check the ML-KEM decapsulation key and decapsulate the ciphertext read from field 4 of the
   verified `S` (which is the received `ct`, since `S` was rebuilt from it); run §6.9.
5. Read message 2 under the pending initiator; its payload MUST be empty; take the checkpoint.
6. Run §6.10; open the keeper with `RS_0` and `lineage`.
7. Install the PSK, write message 3, split, send `noise_final` with its MAC (§6.11).

### 12.4 Daemon receiving `session_rebind`

A flight arrives either on the incumbent signaling stream or on a **candidate**: a fresh edge
attachment the client opened for this rebind, whose routing preface carried a 32-byte routing
nonce and whose proof stream carries the flight, or a direct attachment before its upgrade
(§9.10), whose ctrl stream carries it. The daemon records, with each in-flight attempt, the
candidate it was answered on (or none).

Silent (no reply), in this order:

1. The peer exists.
2. If the flight arrived on a candidate: the candidate is open; an edge candidate's routing nonce
   equals `client_nonce`; and the in-flight attempt, if any, was not answered on a *different* candidate
   that is still open (an attempt answered on the incumbent stream, or on a candidate that has
   since closed, does not block).
3. The peer is authenticated (§3.4) and has a lineage.
4. `session_id` equals the peer's session id; `browser_node_id` equals the delivering peer id.
5. Build `Pr` with the daemon's own `daemon_id`, the request's counter and attempt and the peer's
   `lineage`; build `Rr`.
6. Verify `mac` under `RS_n` over `Rr`.

After the MAC verifies:

7. Clear any held refusal. If the flight arrived on a candidate and the in-flight attempt was
   answered on a candidate that has since closed, discard that attempt and its pending responder.
8. Admission (D8). Failure: authenticated refusal (§9.5).
9. Counter fence (D2). Failure: authenticated refusal.
10. Compute `attempt_digest`. If it equals the in-flight attempt's, answer as D3 and stop.
11. Require `attempt > highest_attempt` (D4). Failure: silent.
12. Draw `daemon_nonce`, encapsulate (key check) with fresh randomness, read
    `next_expected_input_seq`, build `Sr`, run §9.6, start a responder under
    `derive_prologue(session_id, daemon_id, SHA512(Pr))`, read message 1 (empty payload), write
    message 2, run §6.10 with `Sr`, install the successor PSK, compute the answer MAC (§9.4).
    Failure: authenticated refusal `crypto:<stage>`; the previous in-flight attempt stays.
13. Replace the in-flight attempt (recording the candidate, if any) and its pending responder,
    and send `session_rebound`. The incumbent transport stays installed. On a direct attachment
    with no challenge pending, follow it with the challenge of §8, bound to `counter + 1`.

### 12.5 Daemon receiving `noise_final` or `rebind_final`

1. The peer is authenticated; `data` decodes; `mac` decodes to 64 bytes.
2. `rebind_final`: an in-flight attempt exists and was answered on this same candidate (or both
   on no candidate); the MAC verifies under the attempt's `RS_{n+1}` over
   `F(attempt_digest, msg3)`. `noise_final`: no attempt is in flight, `counter = 0`, and the MAC
   verifies under `RS_0` over `F(lineage, msg3)`. Failure: drop; the pending responder stays
   intact.
3. `rebind_final` only: the control link is fresh and the authorization epoch has not expired
   (D9). Failure: drop, and discard the in-flight attempt and its pending responder.
4. Take the pending responder, read message 3, require the handshake complete and the initiator
   static present. Failure: drop (the responder is consumed).
5. Split, install the transport (the peer is now established). For a rebind, commit (§9.8).

### 12.6 Client receiving `session_rebound`, `session_rebind_refused`, `session_rebind_reconciled`, `session_rebind_joined`

1. `session_rebound`: decode; rebuild `Sr` from the retained `Rr` and the received fields; verify
   the answer MAC under `RS_n` over `Ans`. Only then read message 2 (empty payload), decapsulate
   (key check), run §9.6 and §6.10, and proceed as §9.7 and C3. Failure before the MAC verifies:
   drop, attempt unchanged; failure after: abandon the tentative successor and the candidate.
2. `session_rebind_refused`: `reason` passes the §9.5 charset and length; the MAC verifies under
   `RS_n` over `attempt_digest || reason` for the retained `Rr`. Failure: ignore.
3. `session_rebind_reconciled`: `client_nonce` equals the outstanding query's; a tentative
   successor exists; `rebind_counter` is `n` (verify under `RS_n`) or `n + 1` (verify under
   `RS_{n+1}`); the MAC verifies over `Z`; the query's attempt digest equals the tentative one.
   Then C4 or C5. Failure: ignore.
4. `session_rebind_joined`: a join is outstanding on the candidate it arrived on;
   `rebind_counter` equals the keeper's counter; the MAC verifies under `RS_m` over `W` for the
   retained `J` (§9.10). Failure: ignore.

### 12.7 Transport records

As §7.4. Never deliver plaintext from a failed open; never open on a channel without a lane.

### 12.8 Direct upgrade (daemon)

On `webtransport_upgrade_init`, the peer named by `browser_node_id` MUST be authenticated (§3.4),
else the daemon replies `{"type":"webtransport_upgrade_rejected","reason":"not_authenticated"}`.
It records the peer's session id and rebind counter with a fresh challenge; a challenge sent
unprompted behind a direct carrier's `session_rebound` records `counter + 1` (§8). On the proof:

1. A challenge is pending for this attachment and is at most 30 000 ms old (an expired challenge
   is consumed and rejected).
2. The named peer is authenticated and holds a `direct_upgrade_secret` (both hold from
   `session_ready` on, before the genesis `noise_final`); otherwise keep the challenge for a retry.
3. The peer's session id (§3.4) and rebind counter equal those recorded with the challenge;
   otherwise consume the challenge and stop.
4. Consume the challenge, then verify the HMAC (§8) in constant time. Failure: reject.
5. Adopt the attachment and send the ack.

### 12.9 Daemon receiving `session_renew`, `session_rebind_reconcile` and `session_rebind_join`

1. The peer is established (§3.4) and has a lineage; `session_id` equals the peer's session id
   and `browser_node_id` the delivering peer id. Failure: silent.
2. Renewal: build `I`, `Pv`, `Rq` (certificate JSON re-serialized canonically) and verify the
   request MAC under `RS`; require `rebind_counter = counter`. Failure: silent. Then the checks of
   §11; their failure yields an authenticated refusal (`accepted = false`).
3. Reconcile: build `Q` from the request's fields, the peer's lineage and the daemon's own id;
   select `mac` or `successor_mac` per D7 and verify it under the current `RS`. Failure: silent.
4. Join (only on an edge candidate, §9.10): no attempt is in flight; `rebind_counter = counter`;
   build `J` with the candidate's forwarded routing nonce and verify `mac` under the current `RS`.
   Failure: silent. Then answer `session_rebind_joined`, which selects the candidate.

### 12.10 Flow segments

Admit a segment number only after its record 0 opens (§13.1); open records strictly in order and
kill the segment at the first refusal; never treat a FIN or reset as the end of a flow (§13.2);
refuse a segment by stopping it, and re-segment on any stop or reset (§13.4).

## 13. Flow Segments

Source: `packages/merkur-e2e/src/flow.rs`

A tunnel session (`transport.md`, Tunnel Sessions) carries flows: forwarded connections, exec
and SSH. Each direction of a flow rides one carrier stream at a time, a segment, keyed apart from
the transport lanes and from content transfers. A flow that loses its carrier continues on a new
segment over the successor.

### 13.1 Keys and segment numbers

With `epoch` the 64-byte handshake hash (§5.4), `(k1, k2)` the Split keys and the direction bytes
of §10.1:

```text
seed(key, dir)     = HKDF-SHA-512(salt = epoch, ikm = key, info = "merkur.flow.direction\0" || u8(dir), L = 64)
K_s(seed, flow, s) = Expand(prk = seed, info = "merkur.flow.segment\0" || u64be(flow) || u64be(s), L = 32)
```

A sender numbers the segments it sends `s = 1, 2, …` across all its flows and allocates `s` just
before it writes the segment's header, so a number names exactly one key, no key seals twice, and
the numbers a receiver sees stay close together. `s ≤ 2^64 − 2`: a sender that has used it has no
further segment, and the session must be replaced by a rebind or a new genesis, whose new `epoch`
gives every segment new keys. Every handle on a session's flow keys, and every sealer and opener
they made, ends with the Noise session that keyed them, and the session's direction seeds are wiped
when it ends.

A receiver admits a segment number once, through the §7.4 window over `s`, and only after the
segment's record 0 has opened under `K_s` (§13.3): a header nobody sealed moves nothing. A
refused admission consumes nothing. A segment the window refuses, or whose record 0 does not
open, is refused as §13.4 says.

### 13.2 Segment stream

```text
segment = (0x40 | 0x08):u8 || u64be(flow) || u64be(s) || (u16be(len(record_i)) || record_i)…
```

The prefix byte is the edge's flow stream class (`transport.md`, Stream framing); through the edge,
the receiver reads the edge's `u64be(source_attachment)` before it. On a direct connection the
stream carries `segment` exactly, with no prefix ahead of it. `16 ≤ len(record_i) ≤ 16 464`. A
record whose length is outside that range, or whose bytes do not open, kills the segment: no later
record of it is opened. A FIN or a reset is never the end of a flow: a flow's direction ends only
with an authenticated record of the flow layer, and a segment cut short leaves the flow waiting for
its successor.

### 13.3 Records

Record `i` of a segment, `i = 0, 1, …`, is

```text
record_i = ChaChaPoly(K_s, nonce(i), aad = empty, plaintext_i)        // len(plaintext_i) + 16
```

with `nonce(·)` the Noise encoding of §2. The key already binds the epoch, the direction, the
flow and the segment, and the nonce the index, so the AAD is empty, as in §7.2. A segment's
records open strictly in order; `i ≤ 2^64 − 2`. `len(plaintext_i) ≤ 16 448`; an empty plaintext
is valid. Record 0's plaintext is exactly `u64be(offset)` (record 0 is 24 bytes): the byte position
in the flow's direction at which this segment's data begins, so a resume point is authenticated
with the segment that carries it, and a segment is admitted only with it. Records 1 and later
carry the flow layer's items (§13.5).

A receiver delivers each byte of a flow's direction once. Items a segment carries below the
offset the receiver has received (a resume that overlaps what arrived, or a relay replaying a
copy of a genuine segment) are discarded; a segment whose offset is above it leaves a gap and is
refused.

### 13.4 Refusals and supersession

A segment stream is one-way, so a receiver refuses a segment, at admission or later, by
stopping it (STOP_SENDING); the code carries nothing, because the edge does not pass it on. A
sender treats any stop or reset of its segment the same way: its flow is unchanged, it keeps
every item from the delivered offset the receiver last acknowledged, and it sends them again on
a new segment that starts there.

A flow has one current segment per direction: the newest admitted one. A receiver orders a flow's
segments by the session whose keys admitted them, counting its own authentications of the tunnel
session strictly upward, and then by `s`, which starts again at 1 in every session. A newer segment
supersedes the current one, and the receiver stops the older one; one that arrives older than the
current segment, or whose start would leave a gap, is stopped and leaves the current segment
current. A sender ignores a stop or reset of a segment that is no longer its flow's current one. A
successor always starts at the delivered offset the sender last had acknowledged, which is never
above what the receiver received, so supersession loses nothing.

Vector `flow-segment.json`: `i2r_split_hex` and `r2i_split_hex` stand for `k1` and `k2`;
`epoch_hex` is the epoch; each direction sends segments 1 and 2 of flow 3, at offsets 0 and 41,
each with its offset as record 0 and the two plaintexts as records 1 and 2.

### 13.5 Flow items

Source: `packages/merkur-wire/src/tunnel/flow.rs`

Each record plaintext from record 1 on is zero or more whole items:

```text
item = u8(kind) || u16be(len(body)) || body
```

| Kind | Item | Body | Counted |
| --- | --- | --- | --- |
| `0x01` | OPEN | `u8(0x01 connect) ‖ u8(4 or 6) ‖ address ‖ u16be(port)`, `u8(0x02 exec) ‖ terminal ‖ command`, or `u8(0x03 ssh)` | yes |
| `0x02` | DATA | 1 to 16 445 bytes | yes |
| `0x03` | END | empty | yes |
| `0x10` | CREDIT | `u64be(delivered) ‖ u32be(window)` | no |
| `0x11` | RESET | `u32be(code)`: 1 refused, 2 unknown flow, 3 aborted, 4 violation, 5 limit | no |
| `0x12` | BLOCKED | empty | no |

A direction's offset space is the concatenation of its counted items, each occupying its encoded
length; record 0 (§13.3) names the offset of the segment's first counted item, and a segment's
counted items are contiguous from it. A sender keeps every counted item from the offset its peer
last acknowledged and resends them on a successor; an item no segment has written may still
grow, and one any segment wrote never changes. A receiver hands each counted item to its
application once and acknowledges only what the application has written, so every acknowledged
offset is an item boundary. An item that starts below the received offset and ends above it is a
violation.

- **OPEN** is the first item of the client's direction, at offset 0, and nowhere else; the
  daemon's direction has none. A connect target is a loopback address: any other does not
  decode. Every loopback port is reachable: a tunnel session reaches exactly what a terminal
  session of the same delegation could, a shell as the daemon's user. An exec target's terminal
  is `u8(0)` for none, or `u8(1) ‖ u16be(cols) ‖ u16be(rows) ‖ u8(len) ‖ TERM`, with both sizes at
  least 1 and `TERM` 1 to 64 bytes of `[A-Za-z0-9._+-]`; its command is the rest of the body, 1 to
  8 192 bytes with no NUL. The daemon runs it as `ssh` runs one, `shell -c command` in its user's
  home with the login shell terminal sessions start, in a terminal of that size and `TERM` when
  it names one; the flow's DATA is then its exec stream (§13.7). An SSH target's flow carries an
  SSH connection to a server the daemon starts for it, one process per flow, that accepts the
  `none` method, since the flow already authenticated the delegation, and runs everything as the
  daemon's user; its host key is made for that connection, as the flow, not the key,
  authenticates the machine. A daemon runs at most 16 SSH sessions at once, and a genesis past that
  is refused with code 5; a session holds at most 32 session channels, 8 terminals, 64 variables a
  channel and 256 local forwards, and refuses what goes past them.
- **DATA** carries the flow's bytes. **END** ends its direction: no counted item follows it.
- **CREDIT** names, for the direction opposite to the record's, the offset its receiver's
  application has written (`delivered`) and how far past it the sender of that direction may go
  (`window`, at least 64 KiB; a smaller value means 64 KiB). That sender's limit is the greatest
  `delivered + window` it has been given, and never falls. Before any CREDIT each direction may send
  256 KiB. A counted item that would end past the limit its receiver granted is a violation, as is a
  `delivered` above what the end receiving the CREDIT wrote, or one above its last acknowledged
  offset that is off an item boundary; a `delivered` below that offset is stale and changes nothing.
  The first record of every segment carries a CREDIT, unless it carries a RESET. A sender keeps at
  most 64 MiB unacknowledged, whatever window it is granted.
- **BLOCKED** says the sender's own resource bounds, not the window it was granted, stopped it while
  it holds unacknowledged items. A sender sends it once per stall: again only after a CREDIT
  acknowledged more, or as part of a successor segment. A receiver that delivered anything it has
  not credited answers with a CREDIT at once, and otherwise with its next delivery, rather than
  waiting for an eighth of its window.
- **RESET** ends the flow on both ends; nothing after it is read or delivered, it is never
  acknowledged, and its sender keeps nothing to resend. An end that sent one sends it again as
  the first record of every successor segment of the flow, starting at the offset the peer last
  acknowledged. An end whose own END is written and that delivered the peer's sends none: the
  flow has nothing left to abandon. Any violation resets with code 4.

An end is complete once its own END is acknowledged, it delivered the peer's END, and a CREDIT
saying so has left it; a complete end reads nothing more of the flow. A flow whose ENDs were
both exchanged has nothing left to abandon, so a violation after that leaves it as it is until
the client releases it.

### 13.6 Flow lifetime

The client alone decides when a flow is gone. A daemon holds every flow it accepted, open, complete
or reset, until the client releases it; a client releases a flow once it is complete or reset on its
end. A release closes the daemon's end: cleanly when both ENDs were exchanged (the daemon's written,
the client's delivered), even if the client's last CREDIT is still in flight, and otherwise by
aborting it. How the daemon closed is not the flow's outcome, which is the client's: a client that
aborted after the daemon's side had both ENDs is still reported aborted where it ran, and the
target, both of whose directions were shut, sees no difference. A daemon ignores a release of a flow
it does not hold, and never answers a segment for a flow the client still holds with anything it
inferred.

A delegation has one tunnel session at a time on a daemon, and its flows belong to it. A tunnel
session that authenticates for a delegation supersedes the delegation's earlier one, whose peer the
daemon sends `TUNNEL_SUPERSEDED` (`0x43`, empty), whose keys admit nothing from then on, whose
releases release nothing, and whose lineage ends so it cannot rebind back in, and the daemon takes
its `TUNNEL_READY` snapshot in the same step: a segment admitted under the earlier session's keys
creates no flow after that. A client told its tunnel session was superseded disconnects it and does
not authenticate it again on its own; a client runs one tunnel session per delegation and daemon.
A tunnel session's flows end with it on the client, superseded, closed, or stopped by its host: a
session closes only for a reason no retry changes (the daemon unlinked, the delegation refused), and
its successor starts with no flows.

After every authentication of a tunnel session, the daemon's first CTRL message is `TUNNEL_READY`
(`0x41`): the highest flow id it created for the session's delegation, and every flow it holds for
it. The daemon sends the same `TUNNEL_READY` again on every interactive carrier the authentication
links, in case one was lost with its carrier; a client takes only the first of each authentication.
The client releases flows only with `FLOW_RELEASE` (`0x42`).

On a box, the daemon follows `TUNNEL_READY` with `PORTS` (`0x44`) on each of those carriers, and
sends it again to every tunnel session whenever the box user's TCP listeners change: every listener
a connect flow reaches, by the loopback address to connect to. Each `PORTS` is the whole set,
under a generation that rises with each set the daemon tells. Copies sent on different carriers
arrive in any order, so a client takes one only when its generation is above the last it took in
the same Noise session, and it then replaces the last. A daemon that is not a box's sends none; a
terminal session is sent none and drops one.

```text
tunnel_ready = u64be(highest) || flow_set        // no held flow above highest
flow_release = flow_set
flow_set     = u16be(count) || u64be(flow)…      // strictly ascending, count ≤ 1024
ports        = u64be(generation) || u16be(count) || listener…  // ascending, count ≤ 256
listener     = u8(4) || [u8; 4] || u16be(port)   // 127.0.0.0/8
             | u8(6) || [u8; 16] || u16be(port)  // ::1
```

On `TUNNEL_READY` the client resets on its own end every flow it holds that the set does not name
and that any segment ever carried, without sending it again: the daemon never received its OPEN, or
restarted, so resending could reach the target twice. A flow none of whose items ever left the
client keeps waiting to be sent, and takes a fresh id when it first is. It releases every flow the
set names that it does not hold, opens a segment for every flow it holds that the set names, and
allocates every new flow id above `highest` and above every id it allocated before; with no id left
above both, it opens no more flows on that daemon. It never allocates an id 1024 or more above its
oldest flow whose OPEN the daemon has not acknowledged; a daemon acknowledges an OPEN with any
segment for the flow, a RESET included, or with a CREDIT past it. It opens no segment before
`TUNNEL_READY`. The daemon follows: each flow's outbound segments ride the carrier of its current
inbound segment.

A daemon answers a segment for a flow it does not hold with a RESET with code 2, on a segment of its
own for that flow at offset 0, unless the segment is a genesis: offset 0, a first counted item that
is a valid OPEN, and a flow id the daemon's admission window takes. The window
(`merkur_wire::tunnel::CreatedFlows`) takes an id once, and only above its floor, the highest id
created less 1024: flows opened together arrive in any order, and every genesis the client has in
flight lies above the floor, because its ids span less than 1024. A genesis creates the flow, or is
refused with code 5 at the daemon's bound of 1024 flows a delegation; a genesis answered either way
is taken, so a resend of a refused one is not a genesis either. A late copy of a released flow's
genesis creates nothing, its id taken or below the floor; a restarted daemon starts from an empty
window, and no carrier of its predecessor reaches it. A record that starts with a RESET is never
answered. A client that receives a segment for a flow it does not hold stops it and releases the
flow. Code 2 always means reset: a daemon that lost a flow cannot say how it ended. A client that
never releases a flow leaves it held until its next authentication's `TUNNEL_READY`, and an end
whose peer's last CREDIT never arrives stays open until the client's release or its next
authentication.

### 13.7 Exec stream

Source: `packages/merkur-wire/src/tunnel/exec.rs`

An exec flow's DATA bytes, in each direction, are a sequence of frames; frame and item boundaries
are unrelated:

```text
frame = u8(kind) || u16be(len(body)) || body
```

| Kind | Frame | From | Body |
| --- | --- | --- | --- |
| `0x01` | STDIN | client | 1 to 65 535 bytes |
| `0x02` | STDOUT | daemon | 1 to 65 535 bytes |
| `0x03` | STDERR | daemon | 1 to 65 535 bytes |
| `0x04` | WINDOW | client | `u16be(cols) ‖ u16be(rows)`, each at least 1 |
| `0x05` | EXIT | daemon | `u8(0 status, 1 signal) ‖ u32be(value)` |

The client's END is the end of the command's input; WINDOW resizes the command's terminal, and a
command without one takes none. A command in a terminal has one stream, which arrives as STDOUT.
The daemon sends EXIT once the command's output and errors both ended and it exited, and then its
END; input sent after the command closed its input is dropped, so the EXIT still arrives. A frame
its direction does not carry, an empty data frame, a body of the wrong length, anything after
EXIT, and an END inside a frame or, from the daemon, before its EXIT, are violations. A client
whose flow ends without an EXIT reports the command lost; an aborted flow kills the command's
process group, which the daemon reaps only after, so its id names no other process when it does.

The command runs in its own session and process group, with the daemon's environment, as a
terminal session's shell gets it, and `SHELL`, and `TERM` in a terminal. A command in a terminal
ends its output once it exited and the terminal holds nothing more, even when a process it left
behind still holds the terminal, and closing the terminal at the flow's end hangs that process
up; a piped command's output ends only when every process holding its output or errors closed
them, as with `ssh`. A daemon runs at most 64 commands in terminals at once, each holding one of
the machine's terminals, and a genesis past that is refused with code 5. A client whose
application goes before the daemon's END reached it resets the flow, so a command whose client
was killed is killed in turn, while an application closing only its own direction is the end of
the command's input.
