# Which gates a change earns

`bun run gates` matches every changed path against `RULES` in `scripts/gate-policy.ts` and
prints the commands with the selection reason for each path; `--run` executes them and `--all`
adds the deferred minutes-long suites. Every row but prose implies `bazel test //...`; the
table names what a row adds, and a change spanning rows runs the union. The table is generated
by `bun run generate:docs` from the same data and `check:docs` fails when it is stale, so edit
the rules, never the table. Rows marked "by hand" are the browser and Docker harnesses and the
long graphics convergence runs; use `--run --all` to execute them too.

<!-- generated:gate-rules -->
| Changed | Also run | Why |
| --- | --- | --- |
| `**/*.md`, `**/*.mdx`, `docs/**`, `.claude/**`, `.codex/**`, `.agents/**`, `LICENSE`, `.gitignore`, `.worktreeinclude` | `bazel test //:check_docs` only |  |
| the `check:latency-boundaries` hot-path list, `apps/web/src/terminal/**`, `apps/web/src/transport/**`, `apps/web/src/perf/**`, `apps/web/src/*-worker.ts`, `apps/web/src/*-worker-client.ts`, `apps/web/src/*-worker-protocol.ts`, `apps/web/src/renderer-webgpu.ts`, `apps/web/src/terminal-renderer.ts`, `apps/web/src/wasm-loader.ts` (except `**/*.test.ts`, `**/*.test.tsx`) | by hand: `test:e2e:latency` | The browser hot path: the enforced latency-boundary list plus the directories the worker, prediction, display and render code lives in. A test file under those directories is not the render path; it does not earn the edge harness. |
| `apps/server/src/**/*.dragonfly.test.ts`, `apps/server/src/http/daemon-request-auth.ts`, `apps/server/src/services/auth-flow-store.ts`, `apps/server/src/services/browser-session-presence.ts`, `apps/server/src/services/daemon-control-service.ts`, `apps/server/src/services/edge-registry-service.ts`, `apps/server/src/services/rate-limit-service.ts`, `apps/server/src/services/realtime-coordination-service.ts`, `apps/server/src/services/session-issuance-service.ts`, `apps/server/src/services/redis-*.ts` | by hand: `test:dragonfly` | Each source has a `*.dragonfly.test.ts` twin and the pair is updated together, so a change to either side implicates the container run. |
| `apps/daemon/dataplane/src/network/**`, `apps/daemon/dataplane/src/webtransport/**`, `packages/merkur-traversal/**`, `packages/merkur-stun-protocol/**`, `packages/merkur-client-native/src/traversal/**`, `packages/merkur-client-native/src/traversal*.rs`, `packages/merkur-client/src/session/direct.rs`, `packages/merkur-client/src/session.rs`, `packages/merkur-client-native/src/carrier.rs`, `packages/merkur-client-native/src/driver.rs`, `packages/merkur-client-native/src/path_hints.rs`, `scripts/natlab/**`, `apps/stun/src/**`, `apps/stun/Cargo.toml`, `apps/server/src/services/stun-ticket-service.ts`, `apps/server/src/services/stun-ticket-service.test.ts` | by hand: `test:natlab`, `test:e2e:handover` | Ticket and receipt formats are pinned to cross-language vectors; the lab proves traversal across controlled NATs, and handover proves the admitted browser and native paths. |
| `apps/site/**` | by hand: `test:e2e:site` | The pages are proven only as served: `test:e2e:site` builds them and the static server, then reads the headers, the markup without script, the pricing section and the analytics proxy in a browser. |
| `apps/tui/**` | by hand: `test:e2e:transport` | The terminal client is proven only against a real splice: `tui-headless` and `tunnel` drive the built binary in the transport phase. |
| `tools/bolero/**`, `scripts/fuzz-tests.ts`, `packages/merkur-wire/**`, `packages/merkur-codec/**`, `packages/merkur-client/**`, `packages/merkur-e2e/**` (except `**/*.md`) | by hand: `test:fuzz:kani` | The crates the Kani proofs compile, and their runner. The rebind keeper proof stubs `merkur-e2e` functions by signature, so a change anywhere in that crate can break it. |
| `scripts/miri-tests.ts`, `packages/merkur-fec/**`, `packages/merkur-codec/src/mz/**`, `apps/tui/src/sensitive.rs` (except `**/*.md`) | by hand: `test:miri` | The modules whose unsafe code is arithmetic on memory, and their runner. Miri interprets their tests on a pinned nightly (`bun run setup:miri`) and fails on a load, store or borrow Rust’s rules forbid, which a native test run executes without noticing. |
| `packages/merkur-image-worker/**`, `packages/merkur-graphics/**`, `packages/merkur-codec/**`, `apps/daemon/dataplane/src/**`, `apps/daemon/dataplane/Cargo.toml`, `apps/daemon/dataplane/build.rs`, `Cargo.lock` | by hand: `test:graphics:long` | The 64-seed convergence runs spread their seeds across cores; the Kitty one is bound by the kernel launching sandboxed helpers. |
| `tests/e2e/**/*.e2e.ts`, `playwright*.config.mjs`, `scripts/**/playwright*.config.mjs` | owning Playwright suite(s) | Select the spec’s owning Playwright configuration, including calibrated rebind/reorder runs. |
| `tests/e2e/**/*.ts`, `scripts/native-artifacts.ts` (except `tests/e2e/**/*.e2e.ts`, `**/*.test.ts`) | by hand: `test:e2e`, `test:e2e:transport`, `test:e2e:rebind`, `test:e2e:transport:reorder` | Shared fixture changes require their real browser consumers, as well as fixture unit tests. |
| `package.json`, `**/package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `Cargo.lock`, `**/Cargo.lock`, `.cargo/audit.toml` | `check:audit`; `check:js-dependency-policy` |  |
| `packages/protocol/**`, `packages/daemon-control-protocol/**`, `packages/merkur-codec/**`, `packages/merkur-e2e/**`, `packages/merkur-authorization/**`, `packages/merkur-identity-seal/**`, `packages/merkur-wire/**`, `packages/merkur-edge-protocol/**`, `packages/merkur-client/**`, `packages/merkur-client-native/**`, `packages/e2e-wasm/**`, `packages/term-wasm/**`, `packages/merkur-stun-protocol/**`, `packages/merkur-traversal/**`, `packages/shared/src/transport*.ts`, `packages/shared/src/display-stream*.ts`, `packages/shared/src/ipc*.ts`, `packages/shared/src/edge-*.ts`, `packages/shared/src/signaling/**`, `packages/shared/src/terminal.ts`, `packages/auth/src/session-authorization*.ts`, `packages/config/src/reconnect-policy*.ts`, `apps/daemon/dataplane/src/ipc/**`, `apps/daemon/dataplane/src/session/**`, `apps/daemon/dataplane/src/network/**`, `apps/daemon/dataplane/src/webtransport/**`, `apps/daemon/dataplane/src/auth.rs`, `apps/daemon/dataplane/src/connection.rs`, `apps/daemon/dataplane/src/edge_tunnel.rs`, `apps/daemon/dataplane/src/transport.rs`, `apps/daemon/dataplane/src/wt_upgrade.rs`, `apps/daemon/dataplane/src/display/wire.rs`, `apps/daemon/src/config.ts`, `apps/daemon/src/services/dataplane-client*.ts`, `apps/edge/src/**`, `apps/server/src/http/routes/edge-routes*.ts`, `apps/server/src/http/routes/session-routes*.ts`, `apps/server/src/services/edge-registry-service*.ts`, `apps/web/src/session/**`, `apps/web/src/transport/**`, `apps/web/src/lib/webtransport*.ts` | by hand: `test:e2e:transport` | Wire format, channel ids, IPC frames, crypto bootstrap and daemon config: every side of a contract, plus the daemon's IPC surface and config, which are protocol changes even when nothing under `packages/protocol` moved. `bazel test //...` holds every contract test; only the edge harness proves a live session. |
| `apps/daemon/dataplane/src/display/**`, `apps/daemon/dataplane/src/input.rs`, `apps/daemon/dataplane/src/pty/**`, `apps/web/src/terminal/display-*.ts`, `apps/web/src/terminal-worker.ts`, `apps/web/src/transport-worker.ts`, `packages/shared/src/transport-policy.ts`, `scripts/run-edge-harness.ts` (except `**/*.test.ts`, `**/*.test.tsx`) | by hand: `test:e2e:transport` | Display scheduling, mirroring and transport policy are not wire changes, but the edge harness is the only gate that exercises them against a real splice. |
| `apps/daemon/dataplane/src/session/rebind_flow.rs`, `apps/daemon/dataplane/src/session/policy.rs`, `apps/daemon/dataplane/src/session/resume.rs`, `apps/daemon/dataplane/src/edge_tunnel.rs`, `apps/edge/src/splice.rs`, `apps/edge/src/relay.rs`, `packages/merkur-e2e/src/rebind.rs`, `packages/merkur-traversal/**`, `packages/config/src/reconnect-policy.ts`, `packages/merkur-client/src/session*.rs`, `apps/web/src/session/session-state.ts`, `apps/web/src/transport/browser-client-session.ts`, `apps/web/src/transport/client-carrier.ts`, `apps/web/src/session/wake-detector.ts`, `tests/e2e/carrier-rebind.e2e.ts`, `packages/merkur-client/**`, `packages/merkur-client-native/**`, `apps/tui/**`, `tests/e2e/tui-rebind.e2e.ts`, `tests/e2e/fixtures/headless-client.ts` | by hand: `test:e2e:rebind` |  |
<!-- /generated:gate-rules -->

Full transport coverage subsumes the identical latency command, while calibrated rebind and
reorder remain separate. Auth specs select their actual Playwright configuration. Edge specs
omitted from the default harness phases receive an explicit spec filter. Deleted files and
both endpoints of renames participate in selection.

E2E commands share `test-results/verification/web-artifacts` across runs. Each browser build
configuration has a content-addressed directory; source inputs and output bytes are checked
before reuse. Builds publish atomically from unique staging directories; concurrent
publishers validate the winner before discarding their own copy. `PW_E2E_ARTIFACT_ROOT` can
explicitly select a different store. Servers still get fresh databases, Redis processes,
accounts, and daemon fixtures. Build reuse never means session-state reuse. Each transport
phase also owns a separate result directory, so later phases cannot erase earlier failure
traces. `PW_E2E_OUTPUT_DIR` and `PW_E2E_ARTIFACT_ROOT` are harness-owned paths, not server
configuration.

The edge harness syncs the native programs once (`scripts/native-artifacts.ts`), records each
one's SHA-256 in its result, gives its Playwright phases the same bytes, and fails the run if
any changed before it ended; a suite Playwright starts itself syncs in its global setup, and
`MERKUR_TPM_SIM_ADDR` builds the TPM simulator transport. CI builds the programs and the
WebAssembly packages once, and each browser job installs that build and sets
`PW_E2E_NATIVE_PROGRAMS_SYNCED`, under which no harness syncs.
Required functional transport coverage is partitioned across runners at test level, with one
worker per runner. CI's jobs are described in `docs/ci.md`.
