import type { Device } from '@merkur/shared';
import { action, type Component, createEffect, createOptimistic, createSignal } from 'solid-js';

import BusyLabel from '../components/BusyLabel';
import MessageSlot from '../components/MessageSlot';
import { OVERLAY_AUTOFOCUS_ATTRIBUTE, type OverlayControls } from '../components/overlay-controls';
import { ariaBool } from '../lib/aria';

const NAME_REQUIRED_ERROR = 'Enter a machine name.';
const CHANGE_FAILED_ERROR =
  'That change could not be completed. Check your connection and try again.';

interface Props {
  device: Device;
  controls: OverlayControls;
  onRename: (device: Device, name: string) => Promise<boolean>;
}

const RenameDeviceDialog: Component<Props> = (props) => {
  let primaryEl!: HTMLButtonElement;
  let renameInputEl: HTMLInputElement | undefined;
  const [name, setName] = createSignal(() => props.device.name);
  /** True from the press until the rename settles; reverts by itself when it does. */
  const [submitting, setSubmitting] = createOptimistic(false);
  /** The last attempt's error, which the next attempt replaces as it settles. */
  const [failure, setFailure] = createSignal('');
  const [attempt, setAttempt] = createSignal(0);
  const error = (): string => (submitting() ? '' : failure());
  const nameInvalid = (): boolean => error() === NAME_REQUIRED_ERROR;
  // A dialog busy with its rename holds off being dismissed.
  createEffect(submitting, (busy) => {
    props.controls.setBusy(busy);
  });

  const rename = action(function* (device: Device, nextName: string) {
    setSubmitting(true);
    const renamed: boolean = yield props.onRename(device, nextName);
    setFailure(renamed ? '' : CHANGE_FAILED_ERROR);
    setAttempt((count) => count + 1);
    return renamed;
  });

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    if (submitting()) return;
    const nextName = name().trim();
    if (nextName.length === 0) {
      setFailure(NAME_REQUIRED_ERROR);
      setAttempt((count) => count + 1);
      renameInputEl?.focus();
      return;
    }
    void rename(props.device, nextName).then((renamed) => {
      if (renamed) props.controls.dismiss();
      else primaryEl.focus();
    });
  }

  return (
    <form class="dialog" onSubmit={submit}>
      <div class="flex flex-col gap-[5px]">
        <h2
          id="rename-device-title"
          class="text-[16px] font-semibold leading-[1.35] tracking-[-0.018em] text-ink"
        >
          Rename machine
        </h2>
        <MessageSlot
          id="rename-device-description"
          errorId="rename-device-error"
          attempt={attempt()}
          error={error()}
          reserve={[NAME_REQUIRED_ERROR, CHANGE_FAILED_ERROR]}
          class="text-[12.5px] leading-[1.55] text-meta"
        >
          Choose a short name that makes this machine easy to recognize.
        </MessageSlot>
      </div>

      <label class="field-label">
        <span class="field-cap">Machine name</span>
        <input
          ref={renameInputEl}
          value={name()}
          onInput={(event) => setName(event.currentTarget.value)}
          readonly={submitting()}
          aria-disabled={ariaBool(submitting())}
          autocomplete="off"
          aria-invalid={nameInvalid() ? 'true' : undefined}
          aria-describedby={nameInvalid() ? 'rename-device-error' : undefined}
          class="field"
          {...{ [OVERLAY_AUTOFOCUS_ATTRIBUTE]: '' }}
        />
      </label>

      <div class="flex justify-end gap-2">
        <button
          type="button"
          // Refused while the rename runs (`dismiss` holds off a busy dialog);
          // unavailable rather than disabled, so it keeps its place for focus.
          aria-disabled={ariaBool(submitting())}
          onClick={() => props.controls.dismiss()}
          class="btn-quiet"
        >
          Cancel
        </button>
        <button
          ref={primaryEl}
          type="submit"
          aria-busy={ariaBool(submitting())}
          aria-disabled={ariaBool(submitting())}
          class="btn-primary"
        >
          <BusyLabel
            busy={submitting()}
            idle="Save name"
            pending="Saving…"
            spinnerClass="h-3 w-3"
            onFill
          />
        </button>
      </div>
    </form>
  );
};

export default RenameDeviceDialog;
