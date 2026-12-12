import type { Component, Element } from 'solid-js';
import { Show } from 'solid-js';

/** `warn` asks something of the user, `ok` confirms, `plain` states a date or a fact. */
type NoticeTone = 'warn' | 'ok' | 'plain';

const TONE = new Map<NoticeTone, string>([
  ['warn', 'border-warnline bg-warnsoft'],
  ['ok', 'border-okline bg-oksoft'],
  ['plain', 'border-line2 bg-panel'],
]);

/**
 * A line at the head of a settings tab about where the plan stands, with the
 * one action it asks for beside it. A notice that changes while the tab is
 * open is a status, so it is read out when it appears.
 */
const StandingNotice: Component<{
  readonly tone: NoticeTone;
  readonly announce?: boolean;
  readonly action?: { readonly label: string; onPress(): void };
  readonly children: Element;
}> = (props) => (
  <div
    role={props.announce ? 'status' : undefined}
    class={[
      'flex flex-wrap items-center justify-between gap-x-3 gap-y-[10px] rounded-[12px] border border-solid px-[14px] py-3 text-[13px] leading-[1.5] text-body frame:text-[14px]',
      TONE.get(props.tone),
    ]}
  >
    <p class="min-w-0 flex-[1_1_260px]">{props.children}</p>
    <Show when={props.action}>
      {(action) => (
        <button type="button" class="btn-secondary" onClick={() => action().onPress()}>
          {action().label}
        </button>
      )}
    </Show>
  </div>
);

export default StandingNotice;
