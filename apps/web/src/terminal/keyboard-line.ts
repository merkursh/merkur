/**
 * The end of a typed line that the on-screen keyboard did not commit itself: a
 * chord, a toolbar key, dictated or pasted text, another keyboard, or this one
 * going away. The correction analysis closes its line there, and the context
 * prior forgets what it thought came before the next key.
 */
import { recordKeyboardBreak } from './keyboard-diagnostics-store';

const listeners = new Set<() => void>();

export function breakKeyboardLine(): void {
  recordKeyboardBreak();
  for (const listener of listeners) listener();
}

export function subscribeKeyboardLineBreaks(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
