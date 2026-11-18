import { animate } from 'motion';
import { onSettled } from 'solid-js';

import { fadeTransition } from '../lib/motion';

/**
 * A request toast's entrance. It fades, never slides: its buttons are the hit targets from the
 * first frame, and a click made while they were still travelling would land where they had been.
 */
export function fadeInOnSettle(element: () => HTMLElement): void {
  onSettled(() => {
    const motion = animate(element(), { opacity: [0, 1] }, fadeTransition(0.12));
    return () => motion.stop();
  });
}

/**
 * The second click of a double-click lands on whatever replaced a request toast, so a request
 * is answered only by a click aimed at it.
 */
export function singleClick(answer: () => void): (event: MouseEvent) => void {
  return (event) => {
    if (event.detail <= 1) answer();
  };
}
