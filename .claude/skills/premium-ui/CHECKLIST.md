# Premium checklist

Each rule is testable on a screenshot, a recording or the code. Ordered by how often the
user feels a failure. Interaction rules expand [INTERACTION.md](INTERACTION.md);
`bun run check:ui` fails on the mechanical ones.

## Instant

1. Every press shows a visible response within 100 ms; the result lands within 400 ms or the
   control says it is working.
2. Toggles, renames, adds and deletes update optimistically and roll back in place with the
   error beside them.
3. No loading indicator appears for work under about 500 ms; once shown, it stays at least
   about 200 ms. `BusyLabel` and skeletons hold both in CSS.
4. A press registers on pointer down with no ramp in (`active:duration-0`).
5. High-frequency surfaces (palette, list cursor, keyboard actions, tab switches, switching
   machines) do not animate their appearance.

## Steady

6. No state change moves anything else: busy labels, errors and outcomes share one cell
   (`BusyLabel`, `MessageSlot`, `.swap-inline`); measure the boxes across states.
7. Changing or aligned figures use `tabular-nums`.
8. Skeletons match the final layout exactly.
9. Nothing flashes: no one-frame spinner, no blank frame between two surfaces, no
   double image in a cross-fade.
10. Lists keep their height while filtered or loading; rows leave in place and the rest slide
    in after.
11. A pressed or busy control never moves, vanishes or resizes under the resting pointer.

## Caused

12. Nothing in the app moves without an input or a change of fact; no ambient loops.
13. Motion is transform and opacity only; no `transition: all`; no layout property animated.
14. Every animation can be reversed mid-flight and continues from where it is.
15. Reduced motion keeps every state change, minus the travel.
16. Every gesture cancels on release, leave, blur, Escape and unmount.
17. No `setTimeout` stands in for a fact; a hover bridge is computed from the trigger's and
    the popover's rects.

## Quiet

18. Every grey is on the ramp; hover and press move one step.
19. Lines are low-alpha white and as few as the layout allows.
20. One accent per region; status is never colour alone.
21. One display moment per screen at most.
22. Copy is short, specific and in the house voice; placeholders end in `…`.
23. A group of controls shares one surface and one edge.

## Exact

24. Tracking tightens with size per the shortcut table; eyebrows open up.
25. Nested radii are concentric; radius matches the object's kind.
26. `:focus-visible` rings are visible, unclipped and 2 px or more; inside `overflow: hidden`
    or a scroller they are `focusable-inset`.
27. Headings use `text-wrap: balance`.
28. The screen holds at phone width, at the 461 px frame breakpoint and at desktop, and with
    worst-case data (`break-ui`).

## Interaction

29. Every way in and out works: click, Enter, Space, Escape, click outside, blur, unmount.
    After Escape or a click closes something hover opened, it stays closed until the pointer
    or focus leaves its trigger. The keyboard reaches every action.
30. Closing returns focus to the invoker, or through `OverlayHost`'s return chain when the
    invoker is gone; `document.activeElement` is never `body` after a close.
31. A composite widget (tabs, menu, toolbar, listbox, combobox, radio-like tiles, key grid)
    is one Tab stop with arrows, Home and End (`rovingFocus` or `aria-activedescendant`).
32. No busy or just-changed control is `disabled`: it is `aria-disabled` with a handler
    guard. A control unavailable for a reason stays focusable, the reason in
    `aria-describedby`.
33. An action that removes the focused control moves focus to the next sensible control in
    the same handler.
34. A scroller with a fade or sticky chrome sets `scroll-padding`; a focused row is fully
    visible.
35. Control boundaries are `edge` (3:1 or more); a control glyph is never `faint`; focus and
    selection stay visible under `forced-colors: active`.
36. Clipped text has `truncatedTooltip`; no tooltip holds the only copy; an icon button is
    named for its target.
37. A tooltip stays open while hovered and closes on Escape without moving focus.
38. An error sets `aria-invalid` and `aria-describedby` only while shown (`MessageSlot`'s
    `errorId`); a caused result is announced in a live region mounted before it; one region
    per politeness, never re-roled in the same mutation.

## Touch

39. Targets are 44 px on a coarse pointer (`btn`'s `after:` area); pointer targets at
    least 24 px.
40. Inputs are 16 px or larger on a coarse pointer (the floor in `apps/web/uno.config.ts`);
    the viewport never sets `maximum-scale` or `user-scalable=no`.
41. No action exists only on hover; `hover:` comes from the gated variant, never a raw
    `:hover`.
42. A scroller of its own (a sheet's body, a list in a dialog) is `overscroll-contain`, as
    `app-pane` is; no `touchmove` with `preventDefault` stands in for it.
43. A custom gesture surface names the axes the browser keeps: `touch-action: pan-y` on a
    horizontal swipe, `pan-x` on a vertical drag handle, `none` only on a surface that owns
    every axis (the terminal).
44. Control labels are `select-none`, as `btn`, `tab` and `device-row` are; a link or image
    used as a control also takes `[-webkit-touch-callout:none]`, as `HoldButton` does.
    Errors, addresses and codes stay selectable.
45. A text field names its keyboard: `inputmode` (`email`, `numeric` for a mailed code),
    `autocapitalize="none"`, `autocorrect="off"` and `spellcheck={false}` on identifiers and
    codes, and `enterkeyhint` for what Enter does.
46. Full-screen surfaces (the terminal, the frame, phase layers) stay edge to edge under
    `viewport-fit=cover`, with no `env(safe-area-inset-*)` padding.
