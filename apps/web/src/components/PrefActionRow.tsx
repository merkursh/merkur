import type { JSX } from '@solidjs/web';
import type { Component } from 'solid-js';

/** A settings row: what it is, a line on what it does, and the control that does it. */
const PrefActionRow: Component<{
  readonly title: JSX.Element;
  readonly detail: JSX.Element;
  readonly children: JSX.Element;
}> = (props) => (
  <div class="pref-row items-center">
    <div class="min-w-0 flex-1">
      <p class="text-[14px] font-medium leading-5 text-ink">{props.title}</p>
      <p class="text-[11.5px] leading-[1.5] text-meta">{props.detail}</p>
    </div>
    {props.children}
  </div>
);

export default PrefActionRow;
