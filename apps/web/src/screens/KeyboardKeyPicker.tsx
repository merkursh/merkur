import { TERMINAL_US_LAYOUT } from '@merkur/keyboard/layouts/terminal-us';
import { type Component, createMemo, createSignal, createUniqueId, For } from 'solid-js';
import { ariaBool } from '../lib/aria';
import { rovingFocus } from '../lib/roving-focus';
import {
  getVirtualKeyDefinition,
  TOOLBAR_KEY_OPTIONS,
  type VirtualKeyId,
} from '../terminal/virtual-keyboard';

interface Props {
  readonly selected: readonly string[];
  readonly onSelect: (key: VirtualKeyId) => void;
  readonly inputOnly?: boolean;
  /**
   * Why no key can be added right now (the toolbar is full), or undefined
   * while they can. Every key stays reachable and says so.
   */
  readonly unavailableReason?: string;
}

const GROUPS = ['controls', 'alpha', 'numbers', 'symbols'] as const;
const LABELS = { controls: 'Controls', alpha: 'ABC', numbers: '123', symbols: '#+=' };
const ALREADY_ADDED = 'Already in toolbar';

/**
 * Keys to add, in four groups. The groups are tabs over one panel of keys, and
 * the panel is one Tab stop with the arrows moving across it by its geometry,
 * so reaching what follows the picker is never forty presses of Tab.
 *
 * A key that cannot be added (already there, or no room) is `aria-disabled`
 * with its reason, never `disabled`: the key just pressed is the one that
 * becomes unavailable, and a disabled one would drop focus to the body.
 */
const KeyboardKeyPicker: Component<Props> = (props) => {
  const baseId = createUniqueId();
  const panelId = `${baseId}-keys`;
  const tabId = (group: (typeof GROUPS)[number]): string => `${baseId}-${group}`;
  const addedReasonId = `${baseId}-added`;
  const fullReasonId = `${baseId}-full`;
  const [group, setGroup] = createSignal<(typeof GROUPS)[number]>('controls');
  const keys = createMemo(() => {
    const id = group();
    if (id === 'controls') {
      return TOOLBAR_KEY_OPTIONS.filter((key) => {
        const definition = getVirtualKeyDefinition(key);
        return (
          definition !== undefined &&
          (definition.inputKey === undefined || definition.inputKey.length > 1) &&
          (!props.inputOnly || definition.inputKey !== undefined)
        );
      });
    }
    const ids = new Set(
      TERMINAL_US_LAYOUT.layers[id]?.rows.flatMap((row) => row.keys.map((slot) => slot.key)),
    );
    return TOOLBAR_KEY_OPTIONS.filter(
      (key) => ids.has(key) && getVirtualKeyDefinition(key)?.inputKey !== undefined,
    );
  });

  /** The reason a key cannot be added, or undefined when it can. */
  const unavailable = (key: VirtualKeyId): string | undefined => {
    if (props.inputOnly) return undefined;
    if (props.selected.includes(key)) return addedReasonId;
    return props.unavailableReason === undefined ? undefined : fullReasonId;
  };

  return (
    <div>
      {/* One group of segments on one edge: the chosen one is lifted onto its
          own edge, so it reads at 3:1 rather than as a faint fill. */}
      <div
        role="tablist"
        aria-label="Key groups"
        class="mb-3 grid grid-cols-4 gap-1 rounded-md border border-solid border-edge p-1"
        ref={rovingFocus({
          axis: 'horizontal',
          onMove: (item) => {
            const next = GROUPS.find((candidate) => tabId(candidate) === item.id);
            if (next !== undefined) setGroup(next);
          },
        })}
      >
        <For each={GROUPS}>
          {(candidate) => (
            <button
              type="button"
              role="tab"
              id={tabId(candidate)}
              aria-selected={ariaBool(group() === candidate)}
              aria-controls={panelId}
              onClick={() => setGroup(candidate)}
              class={[
                'focusable cursor-pointer rounded-sm border border-solid py-2 text-[12px] font-semibold [@media(pointer:coarse)]:min-h-11',
                {
                  'border-edge bg-lifted text-ink': group() === candidate,
                  'border-transparent bg-transparent text-meta': group() !== candidate,
                },
              ]}
            >
              {LABELS[candidate]}
            </button>
          )}
        </For>
      </div>
      <div
        role="tabpanel"
        id={panelId}
        aria-labelledby={tabId(group())}
        class="m-0 grid grid-cols-5 gap-1.5 rounded-md bg-sunken p-2 sm:grid-cols-8"
        ref={rovingFocus({ axis: 'grid' })}
      >
        <For each={keys()}>
          {(key) => (
            <button
              type="button"
              data-roving-item=""
              aria-label={`${props.inputOnly ? 'Choose' : 'Add'} ${getVirtualKeyDefinition(key)?.label}`}
              aria-pressed={ariaBool(props.selected.includes(key))}
              aria-disabled={unavailable(key) === undefined ? undefined : 'true'}
              aria-describedby={unavailable(key)}
              onClick={() => {
                if (unavailable(key) !== undefined) return;
                props.onSelect(key);
              }}
              class={[
                'focusable h-11 min-w-0 cursor-pointer select-none overflow-hidden rounded-xs border border-solid px-1 text-[12px] font-semibold shadow-[0_1px_0_rgba(0,0,0,0.7)] aria-disabled:cursor-default',
                {
                  'border-accentink/70 bg-accent/35 text-white': props.selected.includes(key),
                  'border-white/8 bg-raised text-white/85': !props.selected.includes(key),
                  'opacity-40': unavailable(key) !== undefined,
                },
              ]}
            >
              {getVirtualKeyDefinition(key)?.label}
            </button>
          )}
        </For>
      </div>
      {/* The reasons, read with the key they describe. Seen as the key's own
          state (lit, or dimmed beside the full count above). */}
      <span id={addedReasonId} hidden>
        {ALREADY_ADDED}
      </span>
      <span id={fullReasonId} hidden>
        {props.unavailableReason ?? ''}
      </span>
    </div>
  );
};

export default KeyboardKeyPicker;
