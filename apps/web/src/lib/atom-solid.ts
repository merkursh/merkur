/**
 * The Effect Atom <-> Solid bridge.
 *
 * Upstream `@effect/atom-solid` is built on `createComputed`, `createResource`
 * and `Context.Provider`, all of which Solid 2 removed, and its peer range
 * excludes Solid 2, so the hooks this app uses live here instead. The contract
 * is unchanged: one registry per owner subtree, atoms read through Solid
 * accessors, and every mount or subscription released through Solid cleanup.
 *
 * An atom is an external push source to Solid, and `from()` is Solid's own
 * primitive for one: a memo over a registry subscription keeps the latest value
 * the registry published, re-subscribes when the memo selects a different atom,
 * and closes the subscription when it re-runs or its owner goes. The
 * subscription delivers the current value as it is made, which `from()` serves
 * without a loading frame, so a fresh accessor reads the atom at once.
 */
import type * as Atom from 'effect/reactivity/Atom';
import * as AtomRegistry from 'effect/reactivity/AtomRegistry';
import {
  type Accessor,
  createComponent,
  createContext,
  createEffect,
  createMemo,
  type Element,
  from,
  onCleanup,
  useContext,
} from 'solid-js';

/** Delivers the current value on subscribe, so a re-subscription is never a gap. */
const SUBSCRIBE_IMMEDIATE = { immediate: true } as const;

/**
 * Carries the `AtomRegistry` for an owner subtree. Default-less on purpose: the
 * device-event loop and the state it publishes must be the *same* atoms
 * everywhere, so a missing provider is a bug worth throwing on rather than a
 * silently divergent second registry.
 */
export const RegistryContext = createContext<AtomRegistry.AtomRegistry>();

/**
 * Creates an `AtomRegistry` for a Solid subtree and disposes it with the owner.
 *
 * `defaultIdleTTL` bounds how long an atom survives with no subscribers; it only
 * affects atoms that are not explicitly kept alive.
 */
export const RegistryProvider = (props: { readonly children?: Element }): Element => {
  const registry = AtomRegistry.make({ defaultIdleTTL: 400 });
  onCleanup(() => registry.dispose());
  return createComponent(RegistryContext, {
    value: registry,
    get children() {
      return props.children;
    },
  });
};

/**
 * Subscribes to an atom in the current registry and exposes it as a Solid
 * accessor. Re-subscribes when the thunk selects a different atom.
 */
export const useAtomValue = <A>(atom: () => Atom.Atom<A>): Accessor<A> => {
  const registry = useContext(RegistryContext);
  return createMemo(() => {
    const current = atom();
    return from<A>((next) => registry.subscribe(current, next, SUBSCRIBE_IMMEDIATE));
  });
};

/**
 * Keeps an atom mounted for the lifetime of the current owner without reading
 * it. Used for atoms that are pure machinery — the device-event recovery loop
 * publishes into other atoms and has no value anything renders. The mount's
 * release is the effect's cleanup.
 */
export const useAtomMount = <A>(atom: () => Atom.Atom<A>): void => {
  const registry = useContext(RegistryContext);
  createEffect(atom, (current) => registry.mount(current));
};
