# The rules in Merkur

Quicksilver already encodes most of the premium rules. Reuse what is here before adding
anything; a new pattern that duplicates one of these is a second system, which is exactly
what reads as unfinished.

## Surfaces and their budgets

- **Web app** (`apps/web`): a tool used all day. Frequency rules apply in full. Rendering of
  the terminal stays off the main thread; chrome motion must never cost the terminal a frame
  (`.claude/rules/frontend.md`).
- **Site** (`apps/site`): seen once per visitor. Showier moments are allowed there, built as
  markup with script only choosing a state (`.claude/rules/site.md`).
- **TUI** (`apps/tui`): a cell grid; the same rules of steadiness and quiet structure apply,
  in characters.

## Colour and depth

`packages/quicksilver/src/tokens.ts` holds the palette, dark only.

- Surfaces step in perceived lightness: `ground` L* 2.3, `sunken` 5.6, `panel` 9.0,
  `raised` 12.5, `lifted` 15.9, `pressed` 19.2. Hover and press move one step up the ramp;
  never invent an in-between grey.
- Text: `ink` for primary, `body` for copy, `meta` for metadata, eyebrows and control glyphs,
  `faint` for placeholders and decoration only. Contrast is noted beside each token.
- Lines: `line1`/`line2`/`line3` are white at 6, 10 and 16 percent. Dividers take `line1`,
  panel and button outlines `line2`, hover and emphasis `line3`.
- Edges: `edge` (white at 36 percent, 3:1 or more on every surface) is the boundary that
  identifies a control (a field, a switch track, a mark); `edgehi` under the pointer or caret.
- Accent: an OKLCH ladder (`accent`, `accentlo` on hover, `accentdn` on press, `accentlt` for
  small marks, `accentink` for text on a tint). One accent per screen region.
- Status: `ok`, `warn`, `bad`, each with `*ink`, `*soft` and `*line` variants. Status is never
  colour alone; it has a glyph or words too.
- Depth: every raised control carries the lit top edge (`shadow-lift`, an inset 1 px of white
  at 6.5 percent); `shadow-raise`, `shadow-float` and `shadow-over` add stacked drop shadows
  for higher layers, on a lighter surface. `shadow-cursor` marks the chosen row with a 1 px
  accent ring. `shadow-glow` is the one control allowed to emit light, painted once and
  never animated.
- Radius says what an object is: `xs` 4 px chips and keys, `sm` 6 px controls and rows, `md`
  10 px cards, `lg` 14 px dialogs and sheets, `xl` 20 px the slabs. From `md` up the corner is
  a superellipse (`corner-smooth`, `corner-shape: superellipse(1.6)`); engines without it draw
  the circular arc. A child inside padding takes a smaller step, never the parent's radius.

## Type

- Faces: Geist for UI, JetBrains Mono for figures and machine text, Instrument Serif for the
  display register (`headline-lead`, `display-md`), at most one display moment per screen.
- Tracking tightens as size grows, as the shortcuts in `packages/quicksilver/src/preset.ts`
  already do: −0.005em at 12 px, −0.008em at 13 px, −0.012em at 14 px, −0.022em at 24 px,
  −0.03em at 36 px; mono eyebrows open up to +0.12em in capitals.
- Mono is for what a machine wrote or a figure on an instrument (an ID, a command, the plates'
  readouts). A date, a count or a price inside a sentence or a row is Geist with
  `tabular-nums`.
- `tabular-nums` on every figure that changes or aligns (`row-num`, large numbers);
  `text-balance` on headlines.
- `frame:` switches the type scale at the 461 px frame breakpoint; size changes go through it,
  not ad hoc media queries.

## Motion values

- Curves: `OUT_EASE` for arrivals and departures, `TRAVEL_EASE` for things crossing the window
  (`packages/quicksilver/src/motion.ts`). CSS and Motion share them.
- Springs, all stated as visual duration and bounce (`apps/web/src/lib/motion.ts`):
  `NAV_SPRING` 0.22 s / 0, `PHASE_SPRING` 0.34 s / 0, `SURFACE_SPRING` 0.26 s / 0.22,
  `SHEET_SPRING` 0.36 s / 0. Navigation never bounces.
- Opacity is never a spring: `fadeTransition`, and `dissolveTransition` (linear) for a swap
  between two full-bleed surfaces.
- `motionDuration` collapses durations under reduced motion; `hintMotion` sets `will-change`
  only for the life of an animation.
- Completion is an animation's own `finished` with a generation counter, never a timer that
  has to agree with it (`ViewLayer`, `Sheet`, `HoldButton`).

## House components

| Need | Use | Where |
| --- | --- | --- |
| A control busy with its own work | `aria-busy` + `aria-disabled`, a guard in the handler, and `BusyLabel` | `apps/web/src/components/BusyLabel.tsx` |
| An error that must not move the dialog | `MessageSlot`, which reserves the longest message | `apps/web/src/components/MessageSlot.tsx` |
| Labels that swap in one cell | `.swap-inline` with `data-on` | `apps/web/uno.config.ts` |
| A screen or row still loading | `SkeletonSection` and `SkeletonRow` over the loaded markup's own classes: known words as `.bone-text` bars, controls as `BoneControl`, unknown lines as `BoneLine`; bones fade in 400 ms in (`.skeleton-late`), hold still and stay 200 ms (`heldForSkeleton`) | `apps/web/src/components/SettingsSkeleton.tsx` |
| An answer taking a skeleton's place | `SkeletonLoading` in place of `<Loading>`, or `createArrival` around a `<Show>`: what were bones fade in over 160 ms, words already shown stay put, an answer that needed no wait cuts in | `apps/web/src/components/Arrival.tsx` |
| A screen opened again | `rememberAnswer` + `startingFrom`: the last answer in the first frame and a fresh one behind it, forgotten on a write and on sign-out; never decrypted secrets, never the plan a purchase is counted from | `apps/web/src/lib/skeleton-hold.ts` |
| A destructive confirm without a dialog | `HoldButton` (1 s fill, drains on release, leave or blur) | `apps/web/src/components/HoldButton.tsx` |
| An immediate on/off setting | `ToggleSwitch` | `apps/web/src/components/ToggleSwitch.tsx` |
| A tooltip | `tooltip()`: 500 ms first open, instant for 300 ms after, 450 ms long press; hoverable, Escape closes it without moving focus | `apps/web/src/components/tooltip.ts` |
| A label that may clip | `truncatedTooltip`, which offers the whole text only while it is clipped | `apps/web/src/components/truncated.ts` |
| Tabs, a menu, a toolbar, a listbox, a tile group, a key grid | `rovingFocus`: one Tab stop, arrows, Home and End | `apps/web/src/lib/roving-focus.ts` |
| A dialog or the palette | `OverlayHost`; dialogs land on `SURFACE_SPRING`, the palette appears and leaves in one frame | `apps/web/src/components/OverlayHost.tsx` |
| A bottom sheet | `Sheet` | `apps/web/src/components/Sheet.tsx` |
| A screen push or pop | `ViewLayer` | `apps/web/src/components/ViewLayer.tsx` |
| The splash to shell handover | `PhaseHost`, with the orb and wordmark as view-transition pairs | `apps/web/src/components/PhaseHost.tsx` |
| A disclosure opening | `revealDisclosure` (opacity and 4 px, space claimed at once) | `apps/web/src/lib/motion.ts` |
| Key caps and key hints | `.keys-only`, hidden where the primary pointer is coarse | `apps/web/uno.config.ts` |
| A scroller with rows below its edge | `.scroll-fade`, driven by CSS scroll timelines, plus `scroll-padding` for the faded band | `apps/web/uno.config.ts` |
| A small control on touch | an `after:` press area of 44 px, as `btn` carries | `packages/quicksilver/src/preset.ts` |

## Settings screens

The `pref-*` shortcuts in `apps/web/uno.config.ts` are the whole vocabulary; a settings tab or
sheet draws no card, divider or heading of its own.

- `pref-section` is a `pref-heading` over a `pref-group`, 28 px from the next. The heading is
  sentence case in Geist, never an eyebrow, and it is `sr-only` where the tab or the plate
  under it already says the word.
- Related settings share one `pref-group`. A group per setting is a stack of boxes in which
  nothing belongs to anything. A group is `panel` on the ground and `raised` in a `Sheet`.
- `pref-row` holds a `pref-name`, an optional `pref-sub` under it, and one control or a
  `pref-value` at the end of the line. Rows are separated by the shared inset rule. A row
  that opens something is `pref-press` and ends in `RowChevron`.
- Terms that must be read before a commitment are `pref-terms`, at the row's full width or in
  the `pref-form` the row's button discloses, beside the button that commits.
- A row's button is `btn-secondary btn-sm`; a destructive one that opens a form is the same
  button with `badink` words, and only the button that commits is `btn-danger`. Actions that
  repeat down a list are `btn-quiet`.
- One of a few, side by side, is `segments` around `segment`s; a choice shown as a picture is
  `ChoiceTile`.
- A control with nothing to act on is not shown; it keeps its space where it can appear.

## Press and focus

- Buttons register on pointer down with zero ramp (`active:duration-0 active:scale-[0.97]` in
  `btn-chrome`) and ease back on release. Hover deepens a filled control.
- `focusable` and `focusable-inset` draw the ring; a row's highlight is its focus indicator,
  so the row does not draw both.
- A list has exactly one cursor: hover moves it, `j`/`k` move it, and both are DOM focus.

## What to check first

The classes of gap a review here finds most often: an overlay that animates on a
high-frequency path, a figure without `tabular-nums`, a busy control made `disabled`, a
colour or grey that is not on the ramp, a state that changes size, a screen only ever seen
with friendly data, a composite widget with a Tab stop per item, focus dropped to `body`
after a close or a removal, a field edged in `line2`, and clipped text with no way to read
it ([INTERACTION.md](INTERACTION.md)).
