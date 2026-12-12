import { createEffect, createMemo, onSettled, untrack } from 'solid-js';

import { attachSteel, type SteelParams, type SteelSurface } from '../lib/steel';
import { useViewShown } from './view-visibility';

export interface SteelRefs {
  /** The element drawn in steel: `steel` and a material's `steel-*` base class. */
  host(element: HTMLElement): void;
  /** A `<canvas class="steel-canvas" aria-hidden="true">`, the host's first child. */
  canvas(element: HTMLCanvasElement): void;
}

/**
 * Draws an element in steel while it is mounted (`lib/steel.ts`). The base
 * class's colour is the plate before the first frame lands and wherever WebGL2
 * is not available; the parameters follow `params`, and a selection eases in.
 * Nothing draws while the screen the element sits on is hidden.
 */
export function createSteel(params: () => SteelParams): SteelRefs {
  let host: HTMLElement | undefined;
  let canvas: HTMLCanvasElement | undefined;
  let surface: SteelSurface | null = null;
  const shown = useViewShown();
  // Read through a memo: a prop's conditional compiles to a memo of its own,
  // which `onSettled` may not create, so the surface is handed a value.
  const current = createMemo(params);
  createEffect(current, (next) => {
    surface?.update(next);
  });
  createEffect(shown, (now) => {
    surface?.setShown(now);
  });
  onSettled(() => {
    if (host === undefined || canvas === undefined) return;
    const attached = attachSteel(host, canvas, untrack(current));
    attached.setShown(untrack(shown));
    surface = attached;
    return () => {
      surface = null;
      attached.destroy();
    };
  });
  return {
    host(element) {
      host = element;
    },
    canvas(element) {
      canvas = element;
    },
  };
}
