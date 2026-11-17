import { type Component, createSignal, type Element, onSettled } from 'solid-js';

import { followVisualViewport } from '../lib/visual-viewport';

/**
 * The one place app-level notices appear: the update banner and a program's
 * open-URL request stack here, centred in the app's column just below the
 * screen's header, rather than each fixing its own corner of the screen.
 *
 * Below the header, not over it: at a phone's width a notice at the very top
 * covered Settings and Log out, and put Reload where Settings had been a
 * moment before. The offset is the header's height (`h-14`, the machine list's
 * and the settings screen's; the terminal's is shorter, so there it clears
 * its header with room to spare), plus the frame's margin on a wide window.
 *
 * Near the top, because the bottom is where a phone's controls are: the home
 * indicator (the page is `viewport-fit=cover`, and a tap inside that inset is
 * the system's first), the on-screen keyboard, the native keyboard. The rail
 * follows the visual viewport, which the native keyboard scrolls away from the
 * layout viewport a fixed element is placed in; it moves on the viewport's own
 * `resize` and `scroll` events and never otherwise.
 */
const NoticeRail: Component<{ children: Element }> = (props) => {
  const [offsetTop, setOffsetTop] = createSignal(0);

  onSettled(
    () => followVisualViewport((viewport) => setOffsetTop(viewport.offsetTop)) ?? undefined,
  );

  return (
    <div
      class="pointer-events-none fixed inset-x-0 top-0 z-[9999] mx-auto flex max-w-[460px] flex-col items-center gap-2 px-4 pt-[calc(env(safe-area-inset-top)+64px)] frame:pt-[88px]"
      style={{ transform: offsetTop() === 0 ? undefined : `translateY(${offsetTop()}px)` }}
    >
      {props.children}
    </div>
  );
};

export default NoticeRail;
