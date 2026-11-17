# The interaction contract

Every control in `apps/web` keeps these thirteen rules. Most interface defects are a broken
one, so a control is not finished until each holds for pointer, keyboard, touch and a screen
reader. Reach for the house primitive named beside a rule before writing a new mechanism;
`bun run check:ui` fails on the mechanical breaches.

## House primitives

| Primitive | Where | Keeps |
| --- | --- | --- |
| `HoldButton` (`busy`) | `components/HoldButton.tsx` | 3, 4: a destructive confirm that stays focused while it works |
| `ToggleSwitch` (`busy`, `describedBy`) | `components/ToggleSwitch.tsx` | 4, 9: a setting that saves in place and says why it is unavailable |
| `MessageSlot` (`errorId`) | `components/MessageSlot.tsx` | 8, 11: an error in a reserved cell, linked to its field while shown |
| `BusyLabel` | `components/BusyLabel.tsx` | 3, 8: busy and idle labels in one cell, with a show delay and a minimum hold |
| `tooltip()` | `components/tooltip.ts` | 9, 10: hoverable, Escape-dismissable, never the only copy |
| `truncatedTooltip` | `components/truncated.ts` | 9: the whole text of a clipped label, only while it is clipped |
| `rovingFocus` | `lib/roving-focus.ts` | 4: one Tab stop and arrow keys for a composite widget |
| `OverlayHost` | `components/OverlayHost.tsx` | 1, 4: focus in, focus trap, and focus back through a return chain |
| `Sheet` | `components/Sheet.tsx` | 1, 12: a bottom sheet with every way out handled |

Paths are under `apps/web/src/`.

## 1. Complete lifecycle

- List every way in and every way out before writing the handler: click, Enter and Space,
  Escape, a click outside, blur, pointer leave, unmount, a hidden tab, a route change.
- After Escape or a click dismisses something that hover opened, it stays closed until the
  pointer leaves its trigger or focus leaves it. Re-opening under a resting pointer is a bug.
- Closing returns focus to the invoker. When the invoker is gone (a row deleted, a screen
  replaced), focus walks `OverlayHost`'s return chain to the nearest surviving control,
  never to `body`.

## 2. Real signals over timers

- No `setTimeout` stands in for a fact. Wait for the event that states it: `transitionend`,
  an animation's `finished`, `pointerleave`, `focusout`, a resolved promise.
- A hover bridge between a trigger and its popover is computed from both rects, never held
  open by a grace delay.

## 3. Nothing moves under a resting pointer

- A pressed control never vanishes, moves or resizes while the pointer rests on it. Busy
  keeps the control in place (`busy`, `aria-busy`).
- Label swaps share one cell (`BusyLabel`, `.swap-inline` with `data-on`), sized by the
  longest label.

## 4. The keyboard is a second full implementation

- A composite widget (tabs, menus, toolbars, listbox and combobox, a group of radio-like
  tiles, a key grid) is one Tab stop. Arrows move inside it, Home and End jump to its ends.
  Use `rovingFocus` from `lib/roving-focus.ts`, or `aria-activedescendant` where focus must
  stay in an input (the palette).
- A control that is busy, or that just changed state, is never `disabled`: that drops focus
  to `body`. It takes `aria-disabled="true"` plus a guard in its handler; `btn-chrome`
  styles `aria-disabled`.
- A control disabled for a reason stays focusable and carries the reason in
  `aria-describedby` (`ToggleSwitch`'s `describedBy`).
- When an action removes the focused control (delete a row, dismiss a notice), the same
  handler moves focus to the next sensible control: the next row, else the previous, else
  the list's heading or action.
- Focus rings are never clipped. Inside `overflow: hidden` or a scroller use
  `focusable-inset`; elsewhere `focusable`.

## 5. Scrollers keep focus in view

- A scroller with a fade or sticky chrome sets `scroll-padding` to the height that covers
  its content, so a focused or scrolled-to row lands fully visible.
- `.scroll-fade` is CSS scroll-driven: no scroll listener decides the fade.

## 6. Contrast lives where it identifies

- A control's boundary (a field, a switch track, a checkbox mark) uses `edge`, 3:1 or more
  on every surface, and `edgehi` under the pointer or caret. Structural lines stay `line1`
  and `line2`; a button is identified by its label and keeps `line2`.
- Status is never colour alone: a glyph or words go with it.
- `faint` is for placeholders and decoration. A control's glyph takes `meta`.
- Under `forced-colors: active`, focus and selection stay visible: draw them with `outline`
  or a border, never with `box-shadow` or a background alone.

## 7. One material per group

- Controls that belong together share one surface and one edge; they do not each draw a box.
- Nested radii are concentric: inner radius is outer radius minus padding minus border.

## 8. Every state reserves its space

- Busy, error, empty and success occupy the final box from the first frame (`MessageSlot`,
  `BusyLabel`, skeletons that match the layout).
- `BusyLabel` and skeletons appear only after a show delay and, once shown, stay for a
  minimum hold, both in CSS, so fast work never flashes.

## 9. Nothing hidden without a way to read it

- Clipped text uses `truncatedTooltip` (`components/truncated.ts`), which offers the whole
  text only while it is clipped.
- A tooltip never holds the only copy of anything: touch has no hover. The visible label or
  an accessible name carries it.
- An icon button is named for its target ("Delete laptop"), not only its verb.

## 10. Tooltips behave

- A tooltip stays open while the pointer moves onto it, and Escape dismisses it without
  moving focus (`tooltip()`).

## 11. Semantics match what is shown

- An error is linked to its field with `aria-invalid` and `aria-describedby` only while it
  is shown (`MessageSlot`'s `errorId`).
- A result the user caused (saved, copied, failed) is announced from a live region that is
  mounted before the message arrives, so the change is heard.
- One live region per politeness level. Never flip `role` or `aria-live` in the same
  mutation that writes the message.

## 12. Touch parity

- Every target is 44 px on a coarse pointer (`btn`'s `after:` press area).
- No affordance exists only on hover: a hover-revealed action is also reachable by tap and
  by keyboard.
- `hover:` styles go through the gated variant (`(hover: hover) and (pointer: fine)` in
  `preset.ts`), never a raw `:hover`.

## 13. Motion inverse to frequency

- Tab switches, the palette and switching machines do not animate. Daily surfaces keep to
  the budget in `SKILL.md`.
