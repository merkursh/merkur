import type { Component } from 'solid-js';

/**
 * The mark heading a notice centred like the terminal's status card: the app
 * telling the reader something happened, or cannot, rather than asking them
 * for something. The well is the circle; the cross, or the check of something
 * done, is the only thing drawn in it, in the header icons' hand: 24 grid, 1.8 stroke, round caps.
 */
const NoticeMark: Component<{ readonly mark: 'cross' | 'check' }> = (props) => (
  <div
    class="grid h-9 w-9 place-items-center rounded-full border border-solid border-line2 bg-raised text-meta shadow-lift"
    aria-hidden="true"
  >
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      class="h-[22px] w-[22px]"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d={props.mark === 'check' ? 'm6.5 12.5 3.7 3.7 7.3-7.9' : 'm7 7 10 10m0-10L7 17'} />
    </svg>
  </div>
);

export default NoticeMark;
