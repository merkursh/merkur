import type { Component } from 'solid-js';

/** The mark at the end of a row that opens what it names. */
const RowChevron: Component = () => (
  <svg
    aria-hidden="true"
    viewBox="0 0 16 16"
    class="h-[14px] w-[14px] shrink-0 text-meta"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
  >
    <path d="M6 3.5 10.5 8 6 12.5" />
  </svg>
);

export default RowChevron;
