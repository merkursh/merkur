import { type Component, type Element, Show } from 'solid-js';

import RowChevron from './RowChevron';

/**
 * The bones of a settings screen whose answer is on its way. Each skeleton is
 * the loaded markup with its facts removed: the same `pref-row` and type
 * classes, so every line is its loaded height at every width; the words it
 * already knows set as bars that wrap where they will; and each control as its
 * own classes and label filled flat. A list that lands puts text where the
 * bones were and moves nothing.
 */

/** A line whose words are not known yet: a bar across part of it, at the line's own height. */
export const BoneLine: Component<{
  /** The bar's share of the line. */
  readonly width: string;
  /** A caption's bar, fainter than a name's. */
  readonly sub?: boolean;
  /** The line's own type, when it is not its container's. */
  readonly class?: string;
}> = (props) => (
  <span class={['relative block h-[1lh]', props.class]}>
    <span
      class={[
        'absolute inset-y-[18%] left-0 rounded-[4px]',
        props.sub === true ? 'bg-white/5' : 'bg-white/9',
      ]}
      style={{ width: props.width }}
    />
  </span>
);

/** A control's footprint: pass its own classes, and its own label as children. */
export const BoneControl: Component<{
  readonly class: string;
  /** A control that draws no surface at rest: only its words are filled. */
  readonly quiet?: boolean;
  readonly children: Element;
}> = (props) => (
  <span
    class={[props.class, props.quiet === true ? 'pointer-events-none' : 'bone-control']}
    aria-hidden="true"
  >
    <Show when={props.quiet} fallback={props.children}>
      <span class="bone-text-sub">{props.children}</span>
    </Show>
  </span>
);

interface RowProps {
  /** Draws the status column, for a list whose loaded rows open with a `StatusGlyph`. */
  readonly glyph?: boolean;
  /** The second and later rows fade, so a guessed count reads as a guess. */
  readonly dim?: boolean;
  /** The row's name, when it is the same whatever the answer: shown as it is. */
  readonly name?: string;
  /** The row's name in the state the answer most likely has: drawn as its bones. */
  readonly nameBones?: string;
  /** The caption in that state, drawn as its bones. */
  readonly subBones?: string;
  /** The loaded row is a name alone, without a caption. */
  readonly nameOnly?: boolean;
  /** The loaded row's control. */
  readonly control?: {
    readonly class: string;
    readonly quiet?: boolean;
    readonly label: Element;
  };
  /** The row opens what it names: its chevron, bare or in an icon button. */
  readonly chevron?: 'bare' | 'button';
  /** The loaded row's classes beyond `pref-row`. */
  readonly class?: string;
}

/** One settings row with its facts removed. */
export const SkeletonRow: Component<RowProps> = (props) => (
  <div
    class={['pref-row', { 'session-row': props.glyph === true }, props.class]}
    style={{ opacity: props.dim === true ? '0.55' : '1' }}
  >
    <Show when={props.glyph}>
      <span class="h-3.5 w-3.5 shrink-0 rounded-full bg-white/10" />
    </Show>
    <span class="min-w-0 flex-1">
      <span class="pref-name">
        <Show
          when={props.name}
          fallback={
            <Show when={props.nameBones} fallback={<BoneLine width="46%" />}>
              {(words) => <span class="bone-text">{words()}</span>}
            </Show>
          }
        >
          {(name) => name()}
        </Show>
      </span>
      <Show when={props.nameOnly !== true}>
        <span class="pref-sub">
          <Show when={props.subBones} fallback={<BoneLine width="68%" sub />}>
            {(words) => <span class="bone-text-sub">{words()}</span>}
          </Show>
        </span>
      </Show>
    </span>
    <Show when={props.control}>
      {(control) => (
        <BoneControl class={control().class} quiet={control().quiet}>
          {control().label}
        </BoneControl>
      )}
    </Show>
    <Show when={props.chevron === 'bare'}>
      <RowChevron />
    </Show>
    <Show when={props.chevron === 'button'}>
      <span class="btn-icon border-transparent">
        <RowChevron />
      </span>
    </Show>
  </div>
);

/**
 * A section of a screen still on its way, laid out as the loaded section is
 * (a column, 8 px apart unless `class` says otherwise). Its bones show only
 * 400 ms in. The first section of a screen names the wait; every section's
 * contents are hidden from assistive technology, which hears the name alone.
 */
export const SkeletonSection: Component<{
  readonly label?: string;
  readonly class?: string;
  readonly children: Element;
}> = (props) => (
  <section
    class="skeleton-late"
    role={props.label === undefined ? undefined : 'status'}
    aria-label={props.label}
  >
    <div class={['flex flex-col', props.class ?? 'gap-2']} aria-hidden="true">
      {props.children}
    </div>
  </section>
);
