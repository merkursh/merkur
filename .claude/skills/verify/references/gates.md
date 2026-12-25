# What each gate covers

## Commands and their warm cost

Warm on a 14-core machine, for the scripts run directly. As Bazel tests,
each also copies its checkout first (about twenty seconds); an unchanged one is a cache hit.
Cold, or after a broad Rust change, the builds grow by an order of magnitude.

| Command | Covers | Warm |
| --- | --- | --- |
| `check:types` | native tsc, `--noUnusedLocals --noUnusedParameters`; `scripts/check-types.ts --files a,b` prints only those files' errors | seconds; ~10 s on a loaded machine |
| `check:lint` | Biome | <1 s |
| `check:latency-boundaries` | hot-path modules importing `effect` | <1 s |
| `check:ui` | the UI contract: `disabled` buttons, clipped text with no tooltip, composite roles without roving focus, `title` tooltips, `role=alert` + `aria-live`, ungated `:hover`; also run on staged files by pre-commit and on edited files by the Stop hook | <1 s |
| `check:span-lifetimes` | `Effect.withSpan` composed with a non-returning effect | <1 s |
| `check:span-attributes` | code bypassing the typed span attribute map, and edge field drift | <1 s |
| `check:dead` | `check:files` reachability + `fallow` unused exports/types | <1 s |
| `check:ratchet` | the tree's dead code, exact clones and hotspots against `fallow-baselines/`; its three fallow analyses run concurrently | ~1 s |
| `check:slop` | anti-slop findings per file and rule against `lint-baselines/anti-slop.json`; Biome with the GritQL rule plugins, over the script files whose bytes are new, and the comment rules over script and Rust files | <1 s; ~16 s when every file is linted |
| `check:docs` | prose paths, links, pinned facts, config/e2e/workspace parity, harness shape | <1 s |
| `check:bazel-sources` | `tools/bazel/sources.bzl` matches the packages, and each declares `package_files()` | <1 s |
| `check:protocol` | `bazel test //:protocol`: every suite holding a side of a wire, IPC, crypto or config contract | seconds when nothing changed |
| `check` | `bazel test //:static_gates //:protocol`, reading CI's remote cache | seconds when nothing changed |
| `test:unit` | `bazel test //...`, reading CI's remote cache; a bare `bazel test` reads only the disk cache (`docs/build.md`) | seconds when nothing changed |
| `check:audit` | advisories in `pnpm-lock.yaml` and every tracked `Cargo.lock`, and yanked Rust releases; install cargo-audit with `setup:audit`; needs network | network |
| `check:js-dependency-policy` | `pnpm-lock.yaml` sources, specs, licenses and install-script trust, read from a script-free install for every platform any locked package names, in `target/js-dependency-policy`; runs beside `check:audit` | seconds on a warm pnpm store |
| `rust:lint` | `bazel test //:rust_lint`: Clippy over every first-party target as a Bazel aspect, cached per crate, sorted by `scripts/rust-lint.ts`. No warning is allowed outside the ratcheted lints, which are held per file and lint to `lint-baselines/clippy.json`. A suppression is `#[expect(lint, reason = "…")]`, and one the lint no longer meets fails | seconds when no crate changed; minutes cold |
| `rust:deps` | `cargo shear`: unused or misplaced crate dependencies; install it with `setup:shear` | ~1 s |
| `bazel test //apps/daemon/dataplane:unit --test_arg=<filter>` | one filtered dataplane run, the `real_helper` modules included when the filter selects them: the test target builds the sandboxed image helper and hands its path over | seconds warm |
| `rust:test` | `bazel test` over every Rust target: each crate's unit, integration and doc tests, the dataplane's `real_helper` modules, and `term-wasm` again in the release profile | seconds when nothing changed |
| `test:graphics:long` | 64-seed convergence, both drivers, seeds across cores | ~20 s |
| `build:native` | `bazel run //tools/bazel/native:sync`, reading CI's remote cache, in the release profile whatever the command line's configuration: the dataplane, image worker and terminal client into apps/daemon/dist, the edge, delay proxy and bulk competitor into apps/edge/dist, keyd into apps/keyd/dist, the terminal client's live driver into apps/tui/dist | seconds when nothing changed |
| `build:web` `build:server` `build:daemon` `build:wasm` | artifacts | — |
| `bench:reconnect` | carrier-recovery latency per failure scenario, in process | ~3.5 min |
| `--cwd apps/server telemetry:smoke` | server telemetry wire contract | — |
| `test:dragonfly` | `*.dragonfly.test.ts` against a real container; starts it and injects `DRAGONFLY_TEST_URL` | — |
| `test:e2e:*`, `test:natlab`, `bench:*`, `profile:*` | see below | minutes |

`rust:lint` (`//:rust_lint`, inside `bazel test //...`) lints every first-party target with Clippy
as a Bazel aspect (`--cap-lints warn`, JSON out, cached per crate) and `scripts/rust-lint.ts`
sorts every finding into one class. Nothing allows a compiler
warning, a default Clippy lint, a lint of `[workspace.lints]`, an `#[expect]` its lint no
longer meets, a panic lint in `merkur-wire`, `merkur-stun-protocol` and
`merkur-edge-protocol`, tests included, or a timer call in a module on a latency path
(`clippy.toml` lists the calls; each such module denies them at the head of its file, tests
exempt): fix the code, or expect the lint where it fires.
Each is printed as the compiler rendered it. Clippy lints first-party targets only, so a
warning in a `[patch]` crate crate_universe builds is not a finding. The ratcheted lints
are counted per file and lint against `lint-baselines/clippy.json` on the terms of
`check:slop`: a file or lint the baseline does not name is allowed nothing, the baseline is
never raised, and a count that dropped fails until `bazel run //:rust_lint -- --tighten`. They are
`cast_possible_truncation`, `cast_sign_loss`, `cast_possible_wrap`, `map_err_ignore`,
`let_underscore_must_use`, `unused_result_ok`, `wildcard_enum_match_arm`, `unwrap_in_result`,
`panic` and `too_many_lines` in every
first-party file, and the panic lints (`unwrap_used`, `expect_used`, `indexing_slicing`,
`string_slice`, `get_unwrap`, `unreachable`) in `merkur-codec`, `merkur-fec`, `merkur-e2e`,
`apps/stun` and `apps/edge`. Vendored `packages/*-patch` crates carry no ratcheted lint.
Counts differ by platform, so the baseline names the host triple it was adopted on and is
compared only there; on any other host the run enforces the first class and says the
baseline was not compared. A build that does not finish, or output that is not rustc's, is
unverified, never a pass.

`rust:test` is the broadest routine gate: it builds and runs every Rust test target. Prefer
one crate's package with module filters; take the whole workspace only when the change
crosses crates.

Test builds use Bazel's default `fastbuild`, which `MODULE.bazel` and `.bazelrc` make Cargo's
test profile: opt-level 1 with line tables for workspace crates, opt-level 3 for
dependencies, debug assertions and overflow checks on. The suites are CPU-bound
simulations, which this profile runs about ten times faster than an unoptimized build while
a one-file incremental rebuild stays at about three seconds. The first build after a
checkout or a worktree is cold for dependencies unless the remote cache holds them. Cargo's
release profile is `--config=release`, or a `release_binary` target that takes it from any
command line: the native sync, `//apps/daemon/dataplane:unit_release` for the benchmarks, and
shipped binaries. Prefer the target: changing `--config` between commands discards Bazel's
analysis cache.

## How a Bun test runs under Bazel

`bun_test_files` (`tools/bazel/bun/bun.bzl`) is one test per test file, `//<package>:<file
without .ts>`, and a `//<package>:test` suite of them; `bazel test //apps/web:src/api.refresh.test`
runs one. Each copies exactly what its file loads (its `<path>.module` target in
`tools/bazel/modules.bzl`: imports, literal `new URL(…, import.meta.url)` names, the nearest
`package.json` and `tsconfig.json`) plus `bunfig.toml`'s preloads into a checkout of its own, so
it reruns only when one of those changed. `node_modules` hold the third-party packages as links
into rules_js's store, with the `.bin` commands pnpm would write; workspace packages link to the
checkout's own directories. What else a file reads, runs or spawns is declared in
`bun_test_files`'s `files` (`data`, `tools`, `browsers`, `checkout`); an undeclared read fails
with ENOENT or "Module not found" for a path under the checkout. Bun, Node (the release
`.node-version` names), Redis and OpenSSL, and the Playwright Chromium, Firefox and WebKit
revisions `playwright-core` names are hermetic. A native helper a script spawns (the display fixture, the
session oracle) is a declared tool on `PATH`; run from the checkout, `scripts/bazel-tool.ts`
builds it with `--config=release`.

`scripts/bazel-sources.ts` generates `tools/bazel/sources.bzl` (the package list `//:sources`
gathers, each importer's dependencies) and `tools/bazel/modules.bzl` (the module graph), and
`check:bazel-sources` (`//:check_bazel_sources`) fails when either is stale or a `BUILD.bazel`
declares no `package_files()`. Rerun it after changing an import, a test file or a
`BUILD.bazel`. The pre-commit hook runs it over a checkout of the index (`--staged`), so a
stale commit fails before CI; where the working tree holds other sessions' files,
`bun run scripts/bazel-sources.ts --staged --write` stages what the index alone generates.

## The static gates

`bun run check:secrets` is a separate, networked scan of staged file contents using the
pinned TruffleHog binary installed by `bun run setup:hooks` (also part of `bun run setup`).
The pre-commit hook runs it automatically; CI independently scans pushed/PR commit ranges.
It is not one of the static gates, and an empty index is not a repository audit.
See `docs/security.md` for the failure policy and full-history audit command.

Native tsc, Biome over the whole repo, the source scans (`check:latency-boundaries`,
`check:ui`, the two span checks), `check:dead`, the fallow ratchet, the anti-slop baseline,
`check:docs`, `check:bazel-sources` and `check:axiom`. Each is the `package.json` script of
its name and a Bazel test of the same name with `-` for `:` (`//:check_lint`), which runs the
script over a checkout of the whole repository that is a Git repository, so the gates see
what Git ignores as a working tree does. `//:check_types` is instead a suite of one test per
TypeScript project (`//:check_types/apps/web/tsconfig.json`), each over the files that
project's `tsc` lists (`TYPE_PROJECTS` in `tools/bazel/modules.bzl`), so only the projects a
change reaches check again, and `//:check_lint` and `//:check_slop` are one test per Bazel
package (`//:check_slop/apps/web/BUILD.bazel`, `//:check_slop/BUILD.bazel` for the root's),
each over that package's own files against the baseline entries it owns. The source scans
and `check:axiom` run over only the parts of the repository they read, as `rust:lint` does.
`//:static_gates` (`BUILD.bazel`) is all of them; `rust:lint` is its own target,
`//:rust_lint`. `bun run check` is the static gates plus `check:protocol`. CI runs them on
every push inside `bazel test //...`:

```
bazel test //:static_gates
```

`check:ratchet` holds the whole tree to `fallow-baselines/`: dead code to `dead-code.json`,
which fallow matches by name, exact clones to `dupes.json`, each file's count of clone
instances, which holds whatever moves inside or around a clone, and every function over the
complexity thresholds to its exact values in `complexity-ceilings.json`. Anything the
baselines do not hold fails, and so does a hotspot that grew. A dead-code entry the tree no
longer has, a file with fewer clones, or a hotspot that shrank fails as loose until
`bun run check:ratchet --tighten` lowers the baselines; `--tighten` refuses while the tree
has a finding they do not hold, so it never adds one. The pre-commit hook runs it with
`--staged`: `fallow audit` against HEAD for what the staged diff introduces, plus the
ceilings and the clone counts of the files it touches, refusing a staged non-prose file that also has unstaged
edits. Renamed-identifier clones print there as notes and never fail.

`check:slop` runs the anti-slop rules over the tree and compares the findings, per file and
per rule, with `lint-baselines/anti-slop.json`. There are two sets. The Biome rules are
GritQL plugins, one file each under `tools/biome/slop/`, listed by `biome.slop.json`, over
script files; `check:lint` does not load them. The comment rules
(`scripts/comment-rules.ts`, named `comment-…`) read the comments of script files and of
first-party Rust: the phrases that put off or doubt what the code does ("for now",
"temporary", "should work", "hopefully"), the code's history ("used to be", "the previous
implementation"), guards against an unnamed case ("just in case", "defensively",
"best-effort"), a `SAFETY:` comment whose whole reason is "safe", and `TODO` or `FIXME` in a
comment that holds no URL. Biome's own type-aware rules are not among the Biome set:
`noUnnecessaryConditions` ignores `noUncheckedIndexedAccess` and reports `while (true)`. A
file or rule the baseline does not name is allowed nothing, so new code meets every
rule; a count above its entry fails and prints each finding with the rule's message, which
is the repair instruction. The baseline is never raised: fix the code. A count below its
entry, or an entry for a deleted file, fails too until `bun run check:slop --tighten` lowers
it, and `--tighten` refuses to raise or add an entry. A `biome-ignore` comment that names
`lint` as a whole or `lint/plugin` fails as well: no rule is suppressed, while a suppression
of one built-in rule (`lint/suspicious/noConsole`) is not the gate's business. The pre-commit
hook runs it with `--staged`, over the files in the index only.

Prose has its own rules (`scripts/prose-rules.ts`: "not X, it's Y" reveals, stock words such
as `seamless` and `robust`, filler frames, bold labels before a colon), with no baseline:
`check:docs` holds every first-party Markdown file to them, and the `commit-msg` hook holds
the commit message to them and refuses an AI attribution trailer
(`scripts/check-commit-message.ts`). A skill installed from another repository, named in
`skills-lock.json`, is not read.

A Biome rule sees one file at a time, so the gate keeps each file's Biome findings under the
file's bytes and the rule set (`test-results/verification/slop-cache.json`;
`MERKUR_GATE_CACHE=0` ignores it). The comment rules read every file on every run, a fraction
of a second. A run lints only what changed and costs under a second; the first run in a
checkout, and the first after a rule, `biome.slop.json`, `scripts/check-slop.ts` or the Biome
version changes, lints every file, about 115 CPU-seconds (16 s on 14 idle cores).

A Biome rule is GritQL, which matches syntax in one file: no scope analysis, no generic alias
instantiation, no recursion (every "all the way down" is a fixed depth). Each rule's file
opens with what it reports and what it cannot see. `tools/biome/slop/cases.json` holds, per
rule, the code it must report and the code it must leave alone, and the cases a rule does
not reach carry what was intended and the limit that stops it; `scripts/check-slop.test.ts`
runs every case through the same Biome invocation as the gate. Change a rule and its cases
together. A rule file that does not compile fails the gate as unverified, never as a pass.
