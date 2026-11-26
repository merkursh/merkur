import type { Component, Element } from 'solid-js';

/**
 * One choice in a group of them: a native radio, visually hidden, inside the
 * tile that draws it, so the browser keeps the group one Tab stop and the
 * arrows select. The tile wears the radio's focus ring. The chosen tile takes
 * the accent edge and fill and nothing else moves — a tile that also grew or
 * lifted would make the choice look like a press that had not finished. The accent, deliberately,
 * where the tab bar and the cursor row use ink: a theme, a face or a box size is
 * a choice that is made once and lived with, and the tint is what makes the chosen one
 * readable at a glance in a row of three previews that are all dark.
 */
const ChoiceTile: Component<{
  readonly name: string;
  readonly selected: boolean;
  readonly padded?: boolean;
  /**
   * Not a choice here, for the reason `describedBy` names. A native disabled
   * radio: the group's arrow keys pass over it, as a radio group's should.
   */
  readonly unavailable?: boolean;
  readonly describedBy?: string;
  readonly children: Element;
  onSelect(): void;
}> = (props) => (
  <label
    class={[
      'block min-w-0 cursor-pointer rounded-md border border-solid text-left tap-transparent transition-[background-color,border-color,transform] duration-tint active:duration-0 active:scale-[0.985] motion-reduce:transition-none has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-color-ring',
      {
        'border-accentline bg-accentsoft': props.selected,
        'border-line2 bg-transparent': !props.selected,
        'px-[14px] py-3': props.padded === true,
        'p-2': props.padded !== true,
        'cursor-default opacity-50': props.unavailable === true,
      },
    ]}
  >
    <input
      type="radio"
      name={props.name}
      class="sr-only"
      checked={props.selected}
      disabled={props.unavailable === true}
      aria-describedby={props.describedBy}
      onChange={() => props.onSelect()}
    />
    {props.children}
  </label>
);

export default ChoiceTile;
