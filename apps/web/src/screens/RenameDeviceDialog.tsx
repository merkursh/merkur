import type { Device } from '@merkur/shared';
import { type Component, createSignal, onFlush } from 'solid-js';

import MessageSlot from '../components/MessageSlot';
import { OVERLAY_AUTOFOCUS_ATTRIBUTE, type OverlayControls } from '../components/overlay-controls';

const NAME_REQUIRED_ERROR = 'Enter a name.';

interface Props {
  device: Device;
  controls: OverlayControls;
  /** Starts the rename; the list shows the new name at once, and any failure itself. */
  onRename: (device: Device, name: string) => Promise<boolean>;
}

/**
 * Renaming closes the dialog at once: the row takes the new name as it closes,
 * and if the server refuses it the old name comes back in place with the
 * reason on the list, where the row is.
 */
const RenameDeviceDialog: Component<Props> = (props) => {
  let renameInputEl: HTMLInputElement | undefined;
  const [name, setName] = createSignal(() => props.device.name);
  const [error, setError] = createSignal('');
  const [attempt, setAttempt] = createSignal(0);
  const nameInvalid = (): boolean => error() === NAME_REQUIRED_ERROR;

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    const nextName = name().trim();
    if (nextName.length === 0) {
      setError(NAME_REQUIRED_ERROR);
      setAttempt((count) => count + 1);
      renameInputEl?.focus();
      return;
    }
    // Closed now: the rename starts in this frame, and an action holds every
    // write made beside its start until it settles.
    onFlush(() => props.controls.dismiss());
    void props.onRename(props.device, nextName);
  }

  return (
    <form class="dialog" onSubmit={submit}>
      <h2
        id="rename-device-title"
        class="text-[16px] font-semibold leading-[1.35] tracking-[-0.018em] text-ink"
      >
        Rename machine
      </h2>

      <label class="field-label">
        <span class="field-cap">Machine name</span>
        <input
          ref={renameInputEl}
          value={name()}
          onInput={(event) => setName(event.currentTarget.value)}
          autocomplete="off"
          aria-invalid={nameInvalid() ? 'true' : undefined}
          aria-describedby={nameInvalid() ? 'rename-device-error' : undefined}
          class="field"
          {...{ [OVERLAY_AUTOFOCUS_ATTRIBUTE]: '' }}
        />
      </label>

      {/* Beside the buttons, so a refusal moves neither them nor the field. */}
      <div class="flex items-center justify-end gap-2">
        <MessageSlot
          errorId="rename-device-error"
          attempt={attempt()}
          error={error()}
          reserve={[NAME_REQUIRED_ERROR]}
          class="min-w-0 flex-1 text-[12.5px] leading-[1.5]"
        >
          {null}
        </MessageSlot>
        <button type="button" onClick={() => props.controls.dismiss()} class="btn-quiet">
          Cancel
        </button>
        <button type="submit" class="btn-primary">
          Save name
        </button>
      </div>
    </form>
  );
};

export default RenameDeviceDialog;
