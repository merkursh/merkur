import { describe, expect, test } from 'bun:test';
import * as Atom from 'effect/reactivity/Atom';
import * as AtomRegistry from 'effect/reactivity/AtomRegistry';
import {
  children,
  createEffect,
  createRenderEffect,
  createRoot,
  createSignal,
  flush,
} from 'solid-js';

import { RegistryContext, useAtomMount, useAtomValue } from './atom-solid';

/** Runs `body` under a provider for `registry`, as the app's tree does; returns its dispose. */
function provide(registry: AtomRegistry.AtomRegistry, body: () => void): () => void {
  let dispose = (): void => undefined;
  createRoot((disposeRoot) => {
    dispose = disposeRoot;
    // A provider is a lazy memo that sets the context and builds its children
    // when read, and is released when nothing reads it: an effect keeps it
    // read, as the renderer's insertion does.
    const tree = RegistryContext({
      value: registry,
      get children() {
        body();
        return null;
      },
    });
    const resolved = children(() => tree);
    createRenderEffect(resolved, () => undefined);
  });
  flush();
  return dispose;
}

/** The registry removes an unread node on its async scheduler, a task later. */
function registrySwept(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Lets the subscription's delivery, one microtask, land, then flushes. */
async function delivered(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  flush();
}

describe('useAtomValue', () => {
  test('reads the atom at once, then every value the registry publishes', async () => {
    const registry = AtomRegistry.make();
    const count = Atom.keepAlive(Atom.make(1));
    const seen: number[] = [];
    let first = 0;
    const dispose = provide(registry, () => {
      const value = useAtomValue(() => count);
      first = value();
      createEffect(value, (next) => {
        seen.push(next);
      });
    });
    expect(first).toBe(1);
    registry.set(count, 2);
    await delivered();
    registry.set(count, 2);
    registry.set(count, 3);
    await delivered();
    expect(seen).toEqual([1, 2, 3]);
    dispose();
  });

  test('follows the atom the thunk selects, and releases every subscription with its owner', async () => {
    const registry = AtomRegistry.make();
    const left = Atom.make('left');
    const right = Atom.make('right');
    const [useRight, setUseRight] = createSignal(false);
    const seen: string[] = [];
    const dispose = provide(registry, () => {
      const value = useAtomValue(() => (useRight() ? right : left));
      createEffect(value, (next) => {
        seen.push(next);
      });
    });
    setUseRight(true);
    flush();
    await delivered();
    registry.set(left, 'left again');
    await delivered();
    expect(seen).toEqual(['left', 'right']);
    dispose();
    await registrySwept();
    // Nothing reads either atom any more, so the registry drops them.
    expect(registry.getNodes().size).toBe(0);
  });
});

describe('useAtomMount', () => {
  test('keeps an atom alive for its owner without reading it', async () => {
    const registry = AtomRegistry.make();
    let runs = 0;
    const machinery = Atom.make(() => {
      runs += 1;
      return runs;
    });
    const dispose = provide(registry, () => {
      useAtomMount(() => machinery);
    });
    expect(runs).toBe(1);
    expect(registry.getNodes().has(machinery)).toBe(true);
    dispose();
    await registrySwept();
    expect(registry.getNodes().has(machinery)).toBe(false);
  });
});
