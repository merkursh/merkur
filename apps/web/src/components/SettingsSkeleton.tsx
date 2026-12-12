import { type Component, Repeat, Show } from 'solid-js';

interface RowProps {
  /** Draws the status column, for a list whose loaded rows open with a `StatusGlyph`. */
  readonly glyph?: boolean;
  /** The second and later rows fade, so a guessed count reads as a guess. */
  readonly dim?: boolean;
  /** The footprint of the row's control (a field or a button), as width classes. */
  readonly control?: string;
}

/**
 * One settings row with its words removed: the same `pref-row`, the name and
 * caption boxes at their own line heights, and the control's footprint, so a
 * list that lands puts text where the bones were and moves nothing.
 */
export const SkeletonRow: Component<RowProps> = (props) => (
  <div
    class={['pref-row', { 'session-row': props.glyph === true }]}
    style={{ opacity: props.dim === true ? '0.55' : '1' }}
  >
    <Show when={props.glyph}>
      <span class="h-3.5 w-3.5 shrink-0 rounded-full bg-white/10" />
    </Show>
    <span class="min-w-0 flex-1">
      <span class="relative block h-[1lh] text-[14px] font-medium">
        <span class="absolute inset-y-[3px] left-0 w-[46%] rounded bg-white/9" />
      </span>
      <span class="relative mt-px block h-[1lh] text-[12px]">
        <span class="absolute inset-y-[2px] left-0 w-[68%] rounded bg-white/5" />
      </span>
    </span>
    <Show when={props.control}>
      {(control) => <span class={['h-[26px] shrink-0 rounded-sm bg-white/6', control()]} />}
    </Show>
  </div>
);

interface SectionProps extends Omit<RowProps, 'dim'> {
  /** The section's heading, which is known before its rows are; a sheet's title stands for it. */
  readonly title?: string;
  /** The line under the heading, when the loaded section has one: it is known before the rows are. */
  readonly description?: string;
  readonly rows: number;
  /** Announces the wait; only the first section of a screen carries it. */
  readonly label?: string;
}

/** A section of rows still on its way: its heading, and its card of bones. */
export const SkeletonSection: Component<SectionProps> = (props) => (
  <section
    class="skeleton-late flex flex-col gap-[10px]"
    role={props.label === undefined ? undefined : 'status'}
    aria-label={props.label}
    aria-hidden={props.label === undefined ? 'true' : undefined}
  >
    <Show when={props.title}>
      {(title) => (
        <span class="eyebrow" aria-hidden="true">
          {title()}
        </span>
      )}
    </Show>
    <Show when={props.description}>
      {(description) => (
        <p class="text-[12.5px] leading-[1.55] text-meta" aria-hidden="true">
          {description()}
        </p>
      )}
    </Show>
    <div class="pref-group">
      <Repeat count={props.rows}>
        {(index) => <SkeletonRow glyph={props.glyph} control={props.control} dim={index > 0} />}
      </Repeat>
    </div>
  </section>
);
