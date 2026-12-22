---
paths:
  - "apps/web/**"
---

# Web app

This is SolidJS, not React. Use Solid primitives and the existing controller patterns.
Keep rendering off the main thread: `terminal-worker.ts`, WASM, and WebGPU own it. The
main thread owns UI and input capture; transport, terminal, and telemetry workers own
everything latency-sensitive. Browser hot-path modules (the list in
`scripts/check-latency-boundaries.ts`) must not import `effect`.

- Keep Effect fibers in controllers and hooks interruptible; stop functions must abort
  controllers and interrupt fibers. The web app uses Effect for async API wrappers, SSE,
  reconnect loops, fiber cleanup, and the Atom-backed device-event lifetime.
- Preserve the reactive boundary: the resilient device-event stream and its cached
  list/status/boot state live in Effect Atom, read through the in-repo bridge in
  `apps/web/src/lib/atom-solid.ts` (a memo over `from()`); other screen and terminal
  controller state uses Solid signals. Upstream `@effect/atom-solid` is unusable here: it
  is built on `createComputed`, `createResource`, and `Context.Provider`, all removed in
  Solid 2, and its peer range excludes 2.x.
- Async UI state is Solid 2's async graph, not hand-kept flags. A read is an async memo or
  signal created by the screen that shows it (`<Loading>`/`<Errored>`, or `loadingValue`
  for a provisional value), an Effect-backed read goes through `lib/effect-solid.ts`, a
  form's submission is `lib/submission.ts`, and a mutation with a predictable result is an
  `action` over `createOptimistic`. No pending counters, request generations, or mirror
  variables for UI state. A write in the same frame as an action's start is held until it
  settles, and an effect callback's return value is its cleanup: brace one that calls
  something.
- Service worker, installed-PWA behavior, push, and notification permissions have
  security and UX implications; exercise them with browser flows when changed.
- Preserve current UnoCSS/Vite/Solid conventions unless the task is explicitly a larger UI
  change.
- Run tests with `bun run test:web`, which takes Solid's client build with its development
  diagnostics (a plain `bun test` resolves the server build, and `src/solid-build.test.ts`
  fails there). CI's `test:e2e:transport` shards prove a worker, prediction, display or
  render-path change; `test:e2e:latency` is the one spec to run when the owner asks.

## UI contract

The rules UI changes break most; `bun run check:ui` fails on the mechanical ones. Depth and
the house primitives: the `premium-ui` skill's `INTERACTION.md`.

- While the terminal draws, nothing else on its screen changes except through an
  OffscreenCanvas drawn on the main thread, as `LinkStatus` draws its strip and readout.
  Changing text or an element `<canvas>` there rebuilds Gecko's display list, which can
  publish an older terminal frame (`docs/performance.md`); attributes alone are free.
- Busy or just-changed controls are `aria-disabled` + `aria-busy` with a handler guard, never
  `disabled` (focus drops to `body`); labels share one cell (`BusyLabel`, `.swap-inline`).
- A control unavailable for a reason stays focusable, the reason in `aria-describedby`.
- Focus never lands on `body`: a close returns it to the invoker (`OverlayHost`'s return
  chain), and a handler that removes the focused control moves focus on itself.
- Tabs, menus, toolbars, listboxes, tile groups and key grids are one Tab stop with arrows,
  Home and End (`rovingFocus`, `lib/roving-focus.ts`).
- A control's boundary (field, switch track, mark) is `edge` (3:1); `line1`/`line2` stay
  structural; a control glyph is `meta`, never `faint`; status is never colour alone.
- Clipped text uses `truncatedTooltip`; tooltips use `components/tooltip.ts`, never hold the
  only copy, and replace `title` (the machine row's and `LinkStatus`'s stay: e2e reads them).
- An error sets `aria-invalid` + `aria-describedby` only while shown (`MessageSlot`'s
  `errorId`); results are announced in a live region mounted before them, one per politeness.
- Targets are 44 px on a coarse pointer; nothing is hover-only; `hover:` only through the
  gated variant, never a raw `:hover`.
