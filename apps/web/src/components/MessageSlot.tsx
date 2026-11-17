import { type Component, type Element, For, Show } from 'solid-js';

interface Props {
  /** The description's id, for the dialog's `aria-describedby`. */
  readonly id?: string;
  /**
   * The error's id. A field the error is about points `aria-describedby` here
   * and sets `aria-invalid` while the error shows, so tabbing back to it reads
   * the error, not only the alert that fired once.
   */
  readonly errorId?: string;
  /** The error to show in place of the description; empty when there is none. */
  readonly error: string;
  /** Every error this slot can show, so the slot is the height of the longest from the start. */
  readonly reserve: readonly string[];
  /** Bumped on every submission that can raise an error; see below. */
  readonly attempt?: number;
  readonly class?: string;
  readonly children: Element;
}

/**
 * A dialog's description and its error in one grid cell.
 *
 * An error mounted below the fields grew a centred dialog from both edges, so
 * Cancel and the primary button moved out from under the pointer at the one
 * moment it was heading back to them. Here the error takes the description's
 * place, the slot is already as tall as the longest message it can hold, and
 * the swap is opacity and three pixels of travel. The description returns the
 * moment the error clears.
 *
 * `attempt` counts submissions. The alert is re-created for each one, so the
 * same error raised twice in a row (an empty name submitted again) is
 * announced again rather than heard as no change.
 */
const MessageSlot: Component<Props> = (props) => (
  <div class={['swap', props.class]}>
    <p id={props.id} data-on={props.error.length === 0}>
      {props.children}
    </p>
    <Show when={(props.attempt ?? 0) + 1} keyed>
      <p id={props.errorId} class="text-badink" role="alert" data-on={props.error.length > 0}>
        {props.error}
      </p>
    </Show>
    <For each={props.reserve}>{(message) => <p aria-hidden="true">{message}</p>}</For>
  </div>
);

export default MessageSlot;
