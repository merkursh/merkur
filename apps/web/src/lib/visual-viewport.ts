/**
 * Follows the visual viewport: `apply` runs now and on every `resize` and
 * `scroll` of it, and the returned function stops. A native keyboard, and the
 * page's own pinch zoom, move the visual viewport without moving the layout
 * viewport a fixed element is placed in, and these two events are the only
 * signal of it. Null where the API is missing: there is nothing to follow.
 */
export function followVisualViewport(
  apply: (viewport: VisualViewport) => void,
): (() => void) | null {
  const viewport = window.visualViewport;
  if (viewport === null) return null;
  const sync = (): void => apply(viewport);
  sync();
  viewport.addEventListener('resize', sync);
  viewport.addEventListener('scroll', sync);
  return () => {
    viewport.removeEventListener('resize', sync);
    viewport.removeEventListener('scroll', sync);
  };
}
