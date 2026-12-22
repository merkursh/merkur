---
name: verify
description: Select and batch Merkur's verification gates for a change - which bun test, bazel test, check:*, test:e2e:*, or test:natlab command a change under apps/*, packages/*, protocol, IPC, Rust, or WASM implicates, how to batch them, their warm cost, and what the cheap gates cannot prove. Use before running tests, when asked what to run, to verify, run the gates, or before reporting a change done.
---

# Verifying a change

A change is proved in three steps, each cheaper than finding the fault in the next:

1. While editing, the one test file or filtered `bazel test` that reproduces the failure and then
   passes. Under Claude Code the Stop hook adds the type errors, UI-contract breaks and doc drift
   in the files the session edited, and wakes the agent only when there are some.
2. After the commit, `bun run preflight`: every test CI's Linux job runs, and CodeQL, on the
   commit's own content in a worktree no session edits (`~/.cache/merkur-preflight`). Bazel reruns
   only what the change reached. The pre-push hook refuses a push to `main` whose tree has no
   recorded pass. Preflights queue, so two sessions never load the machine at once.
3. After the push, `bun run ci:watch` in the background: the browser suites against a real edge
   and daemon, which nothing local covers. It exits 1 at the first failed job with that job's
   failing tests, and 0 at `Linux required`. Do not follow a run with `gh run watch`, which waits
   for every job, macOS's queue included.

The browser, container and proof suites (`gates --run --all`) run locally only when the owner asks.
This skill is the reference for what each gate proves, how to read `bun run gates`, and how to
batch a run the owner asked for.

Verification is **one cached graph**: every unit test and static gate is a Bazel test, and
`bazel test //...` runs only the ones whose declared inputs changed, answering the rest from
the local cache or the BuildBuddy remote cache CI fills. Re-running it with no edit between
costs seconds. Do not guess at an answer the print-only plan gives: "what does this change
earn?" is `bun run gates`, which runs nothing.

Start with `bun run gates`: it reads the working tree (or `--base <ref>`, or `--files a,b`),
matches every changed path against `RULES` in `scripts/gate-policy.ts`, and prints the
commands with the selection reason for each path. Any change but prose earns
`bazel test //...`; a row adds what Bazel does not run: the dependency audit, and the
deferred browser, container and proof suites. `--run` executes the
commands in order and stops at the first failure; `--all` also runs the deferred suites.
Rows printed "by hand" are the browser and Docker harnesses and the long graphics
convergence runs.

Changes confined to prose (`*.md`, `docs/**`) need only `check:docs`. A file no
row matches (a systemd unit, a Dockerfile) still earns `bazel test //...`. `build:native` is
not a gate: run it only when something will *execute* the programs (dev CLI, a harness run
outside the harness scripts, which sync themselves), never to satisfy a test: Bazel builds
what each test declares.

## Batch what you selected

Process spawns dominate small runs.

- While editing, `bun run test:quick` (`bazel test --config=quick //...`) runs every test whose
  inputs changed except those tagged `repository`, which read the whole repository and rerun
  after any edit; `bun run preflight` before the push runs them too.
- One `bazel test` invocation takes every target: Bazel builds what they share once, runs the
  tests side by side, and prints a failing test's log when it finishes. libtest filters pass through `--test_arg`:
  `bazel test //apps/daemon/dataplane:unit --test_arg=session::rebind_flow::tests --test_arg=network::peer::tests`.
  Several packages share an invocation too: `bazel test //packages/merkur-e2e/... //apps/edge/...`.
- Never run `check` plus one of its members.
- Bazel serializes on its server, so a second `bazel` command in the same checkout waits for
  the first.

The hooks in `.claude/settings.json` / `.codex/hooks.json` refuse the redundant combinations
and a backgrounded second Cargo command on one command line.

No test worker spawns synchronously. Bun's synchronous spawn can lose its child's exit
([oven-sh/bun#34069](https://github.com/oven-sh/bun/issues/34069)): the worker spins at 100%
CPU beside a `<defunct>` child, past every test timeout, or the timeout kills the child and
every later synchronous spawn in that worker returns empty. `scripts/test-preload.ts`
therefore replaces `Bun.spawnSync`, which `execFileSync` and `execSync` route through, with a
function that throws; tests and the code they call spawn through `runTestProcess`
(`scripts/test-process.ts`) or an awaited `Bun.spawn`. The same preload makes
`FinalizationRegistry` register nothing (`scripts/test-inert-finalization.ts`): under
`--isolate` a registry outlives its test file, and its cleanup then ran in a global that was
gone, which crashed the worker and aborted the run.

## What the cheap gates cannot tell you

- `check` and `test:unit` can both pass green while sessions are completely broken,
  because neither exercises real daemon-to-dataplane IPC or a real edge splice.
  `test:e2e:transport` is the only gate that does, and every IPC, framing, transport, or
  daemon-config change earns it: CI's shards run it, and a local run is the owner's call.
  `test:e2e:latency` is the fast single-spec variant; `:impaired` runs the `typical` network
  profile with 3% datagram loss and moderate reorder (the exact env is the script in
  `package.json`). No single command runs every spec; each belongs to one Playwright config,
  listed in the generated table in `docs/processes.md`.
- `test:e2e` owns disposable server/account state; the suites whose global setup links a
  daemon sync the native programs first, and the transport suites additionally start a live
  isolated daemon and edge.
- `test:e2e:rebind` is the only end-to-end proof of carrier rebind: it partitions the
  path through the delay proxy, types across the outage, and asserts the session returns
  with its terminal and its input applied once. It is deterministic: a red run is a real
  signal.
- `test:natlab` (Docker, privileged Linux container) is the only place the side-channel
  punch and a v6 pinhole are proven rather than argued, because the lab owns the firewall.
- Generated artifacts must be rebuilt before they are run outside Bazel: Vite and the dev CLI
  read the synced `pkg/` directories and apps/daemon/dist, where staleness surfaces as
  unknown IPC frames or auth timeouts. `bun run dev` and the harnesses sync first.

Benchmarks live behind `bench:*` and `profile:*`; `docs/performance.md` says which one
gates which claim; an outcome is a dated record and is not written into this tree.

## References

| File | Holds |
| --- | --- |
| [`references/gates.md`](references/gates.md) | What each command covers and its warm cost, how a Bun test runs under Bazel, how the lint, slop, ratchet and Clippy gates judge a finding. Read it when a gate fails for a reason its output does not explain, or before changing a gate. |
| [`references/gate-rules.md`](references/gate-rules.md) | Which commands each changed path earns, generated from `RULES`, and how the e2e harness keeps its builds. `bun run gates` answers for one change. |
