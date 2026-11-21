---
paths:
  - "package.json"
  - "apps/*/package.json"
  - "packages/*/package.json"
---

# Dependencies

`pnpm audit` in `check:audit` runs with no `--ignore` and the root `package.json` has no
`overrides` block. Both existed to clear advisories dragged in by `@elysiajs/opentelemetry`'s
`@opentelemetry/sdk-node` pin; that package is gone, along with every `@opentelemetry/*`
dependency. It ignores only what `auditConfig.ignoreGhsas` in `pnpm-workspace.yaml` lists, each
entry with the reason it cannot reach shipped code and the upstream move that removes it. Do not reintroduce an OpenTelemetry SDK: traces, logs and metrics all go
through `effect/observability`, and `docs/observability.md` explains why the
SDK's global context was the fault behind three trace-corruption incidents. `check:audit`
fails on any severity; do not widen it with `--audit-level`. Its `cargo audit` ignores only
what `.cargo/audit.toml` lists, each entry with the reason it cannot run and the upstream
move that removes it. Run `bun add` from the repo
root (`--cwd <dir>` for a package), never from inside a workspace package.

Solid is one 2.x release across its packages. `apps/web` and `apps/site` pin `solid-js`,
`@solidjs/web` and `@solidjs/vite-plugin` exactly, and `apps/site` the
`@solidjs/babel-plugin` its blog compiles with, which the Vite plugin takes as an optional
peer beside `@babel/core`. The packages version independently (`@solidjs/babel-plugin` and
the Vite plugin trail the runtime's patch number), and `@solidjs/signals` and
`@solidjs/compiler` arrive through caret ranges, so `pnpm-lock.yaml` is what holds them.
Move all of them in one change and read the lock afterwards: one version of each, and
`@solidjs/signals` equal to `solid-js`.
