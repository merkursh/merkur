import { cssEase, OUT_EASE } from '@merkur/quicksilver/motion';
import { type Component, type Element, Loading, onSettled } from 'solid-js';

import { prefersReducedMotion } from '../lib/motion';
import { skeletonDelayLeft, skeletonShown } from '../lib/skeleton-hold';

/** How long what landed takes to fade in: short, since the reader has waited already. */
const ARRIVAL_MS = 160;

/**
 * What a settings list's bones stood for: its rows' contents, never the card
 * they are in, and any line outside the rows that says it does.
 */
const ROW_CONTENTS = '.pref-row > *, [data-arrives]';

interface LandedProps {
  /** Selects what the skeleton drew as bones; what it showed as itself stays put. */
  readonly bones?: string;
  /** What stands around the bones shows from the first frame, so it never fades with them. */
  readonly framed?: boolean;
}

interface Arrival {
  /** The ref of the element the skeleton and its answer take turns in. */
  host(element: HTMLElement): void;
  /** Hands back the skeleton, and notes that the reader is waiting from now. */
  waiting(skeleton: Element): Element;
  /**
   * The `--skeleton-delay` for bones drawn inside the answer, still waiting on
   * reads of their own: what is left of the skeleton's delay, so bones already
   * on screen stay there. Read it while the answer is being drawn.
   */
  bonesDelay(): string;
  /** Goes beside what replaces the skeleton, and fades it in once it is in the document. */
  readonly Landed: Component<LandedProps>;
}

/**
 * How an answer takes a skeleton's place. Both are laid out alike, so the swap
 * moves nothing; what were bones fade in as text, and words the skeleton
 * already showed do not blink. An answer that beat the bones fades in whole,
 * over the blank it replaces, and one that needed no wait is simply there: a
 * tab switch cuts.
 */
export function createArrival(): Arrival {
  let host!: HTMLElement;
  let since: number | null = null;
  return {
    host(element) {
      host = element;
    },
    waiting(skeleton) {
      since = performance.now();
      return skeleton;
    },
    bonesDelay: () => `${skeletonDelayLeft(since ?? performance.now())}ms`,
    Landed(props) {
      onSettled(() => {
        if (since === null || prefersReducedMotion()) return;
        const whole = props.framed !== true && !skeletonShown(since);
        since = null;
        const fadeIn = (): void => {
          const landed = whole ? host.children : host.querySelectorAll(props.bones ?? ROW_CONTENTS);
          for (const element of landed) {
            // No end frame: the fade ends at the element's own opacity and leaves no style behind.
            element.animate([{ opacity: 0, offset: 0 }], {
              duration: ARRIVAL_MS,
              easing: cssEase(OUT_EASE),
            });
          }
        };
        if (host.childElementCount > 0) {
          fadeIn();
          return;
        }
        // A blank with nothing in its place yet: a `<Reveal>` is holding the
        // answer for its siblings, and puts it in the document later.
        const placed = new MutationObserver(() => {
          placed.disconnect();
          fadeIn();
        });
        placed.observe(host, { childList: true });
        return () => placed.disconnect();
      });
      return null;
    },
  };
}

/** A `<Loading>` whose fallback is a skeleton: the answer fades in where the bones were. */
export const SkeletonLoading: Component<{
  readonly fallback: Element;
  readonly bones?: string;
  readonly children: Element;
}> = (props) => {
  const { host, waiting, Landed } = createArrival();
  return (
    <div ref={host} class="contents">
      <Loading fallback={waiting(props.fallback)}>
        {props.children}
        <Landed bones={props.bones} />
      </Loading>
    </div>
  );
};
