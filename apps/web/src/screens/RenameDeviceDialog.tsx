import type { Device } from '@merkur/shared';
import { type Component, createEffect, createSignal } from 'solid-js';

import BusyLabel from '../components/BusyLabel';
import MessageSlot from '../components/MessageSlot';
import { OVERLAY_AUTOFOCUS_ATTRIBUTE, type OverlayControls } from '../components/overlay-controls';
import { ariaBool } from '../lib/aria';
import { createSubmission, DONE, refused } from '../lib/submission';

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
  const rename = createSubmission(async (device: Device, nextName: string) =>
    (await props.onRename(device, nextName)) ? DONE : refused(CHANGE_FAILED_ERROR),
  );
  const submitting = rename.pending;
  const error = (): string => rename.failure() ?? '';
  const nameInvalid = (): boolean => error() === NAME_REQUIRED_ERROR;
  // A dialog busy with its rename holds off being dismissed.
  createEffect(submitting, (busy) => {
    props.controls.setBusy(busy);
  });

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    if (submitting()) return;
    const nextName = name().trim();
    if (nextName.length === 0) {
      rename.refuse(NAME_REQUIRED_ERROR);
      renameInputEl?.focus();
      return;
    }
    void rename.submit(props.device, nextName).then((answer) => {
      if (answer.kind === 'done') props.controls.dismiss();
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
          attempt={rename.attempt()}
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
