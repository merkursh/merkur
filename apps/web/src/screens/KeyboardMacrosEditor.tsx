import {
  type KeyboardMacro,
  type KeyboardMacroStep,
  MAX_KEYBOARD_MACRO_NAME_LENGTH,
  MAX_KEYBOARD_MACRO_STEPS,
  MAX_KEYBOARD_MACROS,
  MAX_TOOLBAR_KEYS,
} from '@merkur/shared';
import { type Component, createSignal, createUniqueId, For, flush, Show } from 'solid-js';
import HoldButton from '../components/HoldButton';
import MessageSlot from '../components/MessageSlot';
import { ariaBool } from '../lib/aria';
import {
  addToolbarKey,
  getVirtualKeyDefinition,
  removeToolbarKey,
  type VirtualKeyboardPreferences,
} from '../terminal/virtual-keyboard';
import KeyboardKeyPicker from './KeyboardKeyPicker';

interface Props {
  readonly preferences: VirtualKeyboardPreferences;
  readonly onChange: (preferences: VirtualKeyboardPreferences) => void;
  /** Says a result in the sheet's one status region. */
  readonly announce: (message: string) => void;
}

const MODIFIERS = ['ctrl', 'alt', 'shift', 'meta'] as const;
const MODIFIER_LABELS = { ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift', meta: 'Cmd' };
const EMPTY_STEP: KeyboardMacroStep = {
  key: 'key-c',
  ctrl: false,
  alt: false,
  shift: false,
  meta: false,
};

const NAME_REQUIRED = 'Give the macro a name.';
const STEPS_REQUIRED = 'Add at least one step.';
const MACROS_FULL = 'Delete a macro to create another.';
const VALIDATION_ERRORS = [NAME_REQUIRED, STEPS_REQUIRED, MACROS_FULL] as const;

/** What a refused save is about: the name field, the steps, or the macro count. */
type SaveProblem = 'name' | 'steps' | 'full';

/** A step's small controls reach a finger's 44px on a coarse pointer. */
const STEP_CONTROL = 'btn-ghost btn-sm [@media(pointer:coarse)]:min-w-11';

function formatMacroStep(step: KeyboardMacroStep): string {
  return [
    ...MODIFIERS.filter((modifier) => step[modifier]).map((modifier) => MODIFIER_LABELS[modifier]),
    getVirtualKeyDefinition(step.key)?.label ?? step.key,
  ].join(' + ');
}

/**
 * Named key sequences: the saved ones, and a form that makes or edits one.
 *
 * Every action that removes the control it was pressed on (deleting a macro,
 * removing a step, closing an edit) hands focus to the next sensible control
 * itself and says what happened in the sheet's status region, so a
 * keyboard never lands on the body and a screen reader hears the result.
 */
const KeyboardMacrosEditor: Component<Props> = (props) => {
  const id = createUniqueId();
  const nameId = `${id}-name`;
  const errorId = `${id}-error`;
  const toolbarFullId = `${id}-toolbar-full`;
  const stepsFullId = `${id}-steps-full`;
  const [editingId, setEditingId] = createSignal<KeyboardMacro['id'] | null>(null);
  const [name, setName] = createSignal('');
  const [steps, setSteps] = createSignal<readonly KeyboardMacroStep[]>([]);
  const [step, setStep] = createSignal<KeyboardMacroStep>(EMPTY_STEP);
  const [editingStep, setEditingStep] = createSignal<number | null>(null);
  const [problem, setProblem] = createSignal<SaveProblem | null>(null);
  const [attempt, setAttempt] = createSignal(0);
  let rootEl!: HTMLDivElement;
  let nameEl!: HTMLInputElement;
  let addStepEl!: HTMLButtonElement;
  let headingEl!: HTMLHeadingElement;

  const toolbarFull = (): boolean => props.preferences.toolbarKeys.length >= MAX_TOOLBAR_KEYS;
  const stepsFull = (): boolean =>
    editingStep() === null && steps().length >= MAX_KEYBOARD_MACRO_STEPS;
  const error = (): string => {
    const current = problem();
    if (current === 'name') return NAME_REQUIRED;
    if (current === 'steps') return STEPS_REQUIRED;
    if (current === 'full') return MACROS_FULL;
    return '';
  };

  const announce = (message: string): void => props.announce(message);

  /** Focus, once the change that removed or moved the target has reached the document. */
  function focusAfterRender(find: () => HTMLElement | null | undefined): void {
    flush();
    find()?.focus();
  }

  function reset(): void {
    setEditingId(null);
    setName('');
    setSteps([]);
    setStep(EMPTY_STEP);
    setEditingStep(null);
    setProblem(null);
  }

  function save(event: SubmitEvent): void {
    event.preventDefault();
    const displayName = name().trim();
    const refusal: SaveProblem | null = !displayName
      ? 'name'
      : steps().length === 0
        ? 'steps'
        : editingId() === null && props.preferences.macros.length >= MAX_KEYBOARD_MACROS
          ? 'full'
          : null;
    setAttempt((count) => count + 1);
    setProblem(refusal);
    if (refusal === 'name') nameEl.focus();
    if (refusal === 'steps') addStepEl.focus();
    if (refusal !== null) return;
    const macro: KeyboardMacro = {
      id: editingId() ?? `macro:${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`,
      name: displayName,
      steps:
        editingStep() === null
          ? steps()
          : steps().map((current, index) => (index === editingStep() ? step() : current)),
    };
    const macros =
      editingId() === null
        ? [...props.preferences.macros, macro]
        : props.preferences.macros.map((current) => (current.id === macro.id ? macro : current));
    props.onChange({ ...props.preferences, macros });
    reset();
    // The form empties under the button that saved it; the saved macro's row
    // is where the result is, so focus goes there.
    focusAfterRender(() => macroControl(macro.id, 'edit'));
    announce(`Saved ${displayName}`);
  }

  function macroControl(macroId: string, control: 'edit' | 'delete'): HTMLElement | null {
    for (const row of rootEl.querySelectorAll<HTMLElement>('[data-macro-row]')) {
      if (row.dataset.macroRow === macroId) {
        // The hold control's marker is on its label, inside the button.
        return (
          row.querySelector<HTMLElement>(`[data-macro-control="${control}"]`)?.closest('button') ??
          null
        );
      }
    }
    return null;
  }

  function editMacro(macro: KeyboardMacro): void {
    setEditingId(macro.id);
    setName(macro.name);
    setSteps(macro.steps);
    setEditingStep(null);
    setStep(EMPTY_STEP);
    setProblem(null);
    // The macro is loaded into the form below: the caret goes to its name.
    nameEl.focus();
    announce(`Editing ${macro.name}`);
  }

  function cancelEdit(): void {
    const macroId = editingId();
    reset();
    // Back to the row the edit was opened from.
    focusAfterRender(() => (macroId === null ? nameEl : macroControl(macroId, 'edit')) ?? nameEl);
  }

  function deleteMacro(macro: KeyboardMacro): void {
    const index = props.preferences.macros.findIndex((current) => current.id === macro.id);
    const neighbour =
      props.preferences.macros[index + 1]?.id ?? props.preferences.macros[index - 1]?.id ?? null;
    props.onChange({
      ...props.preferences,
      macros: props.preferences.macros.filter((current) => current.id !== macro.id),
      toolbarKeys: removeToolbarKey(props.preferences.toolbarKeys, macro.id),
    });
    if (editingId() === macro.id) reset();
    if (problem() === 'full') setProblem(null);
    focusAfterRender(() =>
      neighbour === null ? headingEl : (macroControl(neighbour, 'delete') ?? headingEl),
    );
    announce(`Deleted ${macro.name}`);
  }

  function toggleToolbar(macro: KeyboardMacro): void {
    const onToolbar = props.preferences.toolbarKeys.includes(macro.id);
    if (!onToolbar && toolbarFull()) return;
    props.onChange({
      ...props.preferences,
      toolbarKeys: onToolbar
        ? removeToolbarKey(props.preferences.toolbarKeys, macro.id)
        : addToolbarKey(props.preferences.toolbarKeys, macro.id, props.preferences.macros),
    });
    announce(onToolbar ? `Removed ${macro.name} from toolbar` : `Added ${macro.name} to toolbar`);
  }

  function moveStep(index: number, direction: -1 | 1): void {
    const next = [...steps()];
    const target = index + direction;
    const moved = next[index];
    const other = next[target];
    if (moved === undefined || other === undefined) return;
    next[target] = moved;
    next[index] = other;
    setSteps(next);
    setEditingStep(null);
    // The same control on the step's new row: a run of presses keeps moving it.
    const control = direction < 0 ? 'up' : 'down';
    focusAfterRender(() => stepControl(target, control));
    announce(`Moved step to position ${target + 1} of ${next.length}`);
  }

  function removeStep(index: number): void {
    const next = steps().filter((_, i) => i !== index);
    setSteps(next);
    setEditingStep(null);
    focusAfterRender(
      () => stepControl(index, 'remove') ?? stepControl(index - 1, 'remove') ?? addStepEl,
    );
    announce(`Removed step ${index + 1}`);
  }

  function stepControl(index: number, control: 'up' | 'down' | 'remove'): HTMLElement | null {
    const row = rootEl.querySelectorAll<HTMLElement>('[data-macro-step]')[index];
    return row?.querySelector<HTMLElement>(`[data-step-control="${control}"]`) ?? null;
  }

  function commitStep(): void {
    if (stepsFull()) return;
    const index = editingStep();
    setSteps(
      index === null
        ? [...steps(), step()]
        : steps().map((current, i) => (i === index ? step() : current)),
    );
    setEditingStep(null);
    if (problem() === 'steps') setProblem(null);
    announce(
      index === null ? `Added step ${formatMacroStep(step())}` : `Updated step ${index + 1}`,
    );
  }

  return (
    <div ref={rootEl} class="mx-auto w-full max-w-[680px]">
      <p data-macros-intro="" tabindex="-1" class="pb-4 text-[12px] leading-[1.55] text-meta">
        Combine keys into a named shortcut. Each tap runs its steps in order.
      </p>
      <span id={toolbarFullId} hidden>
        Toolbar full, {MAX_TOOLBAR_KEYS} of {MAX_TOOLBAR_KEYS}
      </span>
      <span id={stepsFullId} hidden>
        Up to {MAX_KEYBOARD_MACRO_STEPS} steps
      </span>
      <Show when={props.preferences.macros.length > 0}>
        <div class="pref-group mb-5">
          <For each={props.preferences.macros}>
            {(macro) => {
              const onToolbar = (): boolean => props.preferences.toolbarKeys.includes(macro.id);
              const toolbarUnavailable = (): boolean => !onToolbar() && toolbarFull();
              return (
                <div data-macro-row={macro.id} class="pref-row flex-wrap gap-2">
                  <button
                    type="button"
                    data-macro-control="edit"
                    aria-label={`Edit ${macro.name}`}
                    class="focusable min-w-0 flex-1 cursor-pointer border-none bg-transparent text-left"
                    onClick={() => editMacro(macro)}
                  >
                    <span class="pref-name [overflow-wrap:anywhere]">{macro.name}</span>
                    <span class="pref-sub [overflow-wrap:anywhere]">
                      {macro.steps.map(formatMacroStep).join(' → ')}
                    </span>
                  </button>
                  <button
                    type="button"
                    class="btn-ghost btn-sm"
                    aria-label={
                      onToolbar()
                        ? `Remove ${macro.name} from toolbar`
                        : `Add ${macro.name} to toolbar`
                    }
                    aria-disabled={toolbarUnavailable() ? 'true' : undefined}
                    aria-describedby={toolbarUnavailable() ? toolbarFullId : undefined}
                    onClick={() => toggleToolbar(macro)}
                  >
                    {/* Both labels in one cell, so the switch moves nothing beside it. */}
                    <span class="swap-inline">
                      <span data-on={!onToolbar()}>Add to toolbar</span>
                      <span data-on={onToolbar()}>Remove from toolbar</span>
                    </span>
                  </button>
                  <HoldButton
                    label={`Hold to delete ${macro.name}`}
                    class="btn-ghost btn-sm text-meta"
                    onConfirm={() => deleteMacro(macro)}
                  >
                    <span data-macro-control="delete" class="contents">
                      Hold to delete
                    </span>
                  </HoldButton>
                </div>
              );
            }}
          </For>
        </div>
      </Show>
      <form onSubmit={save}>
        <div class="mb-3 flex items-center justify-between gap-3">
          <h3
            ref={headingEl}
            tabindex="-1"
            class="rounded-xs text-[13px] font-semibold text-ink focusable"
          >
            {editingId() === null ? 'New macro' : 'Edit macro'}
          </h3>
          <Show when={editingId() !== null}>
            <button type="button" class="btn-ghost btn-sm" onClick={cancelEdit}>
              Cancel
            </button>
          </Show>
        </div>
        <label class="mb-4 block text-[12px] font-medium text-body" for={nameId}>
          Display name
          <input
            ref={nameEl}
            id={nameId}
            class="field mt-2 h-11 w-full"
            maxlength={MAX_KEYBOARD_MACRO_NAME_LENGTH}
            value={name()}
            aria-invalid={problem() === 'name' ? 'true' : undefined}
            aria-describedby={problem() === 'name' ? errorId : undefined}
            onInput={(event) => {
              setName(event.currentTarget.value);
              if (problem() === 'name') setProblem(null);
            }}
            placeholder="e.g. Interrupt or Next pane"
          />
        </label>
        <Show when={steps().length > 0}>
          <ol aria-label="Macro steps" class="mb-4 list-none rounded-md bg-sunken p-2">
            <For each={steps()}>
              {(current, index) => (
                <li data-macro-step="" class="flex items-center gap-1">
                  {/* Named by what it shows, so a spoken "3. Tab" finds it. */}
                  <button
                    type="button"
                    class="focusable min-h-11 min-w-0 flex-1 cursor-pointer border-none bg-transparent px-2 text-left text-[13px] text-ink"
                    aria-description="Edit this step"
                    aria-pressed={ariaBool(editingStep() === index())}
                    onClick={() => {
                      setEditingStep(index());
                      setStep(current);
                    }}
                  >
                    {index() + 1}. {formatMacroStep(current)}
                  </button>
                  <button
                    type="button"
                    data-step-control="up"
                    class={STEP_CONTROL}
                    aria-label={`Move step ${index() + 1} up`}
                    aria-disabled={index() === 0 ? 'true' : undefined}
                    onClick={() => {
                      if (index() > 0) moveStep(index(), -1);
                    }}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    data-step-control="down"
                    class={STEP_CONTROL}
                    aria-label={`Move step ${index() + 1} down`}
                    aria-disabled={index() === steps().length - 1 ? 'true' : undefined}
                    onClick={() => {
                      if (index() < steps().length - 1) moveStep(index(), 1);
                    }}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    data-step-control="remove"
                    class={STEP_CONTROL}
                    aria-label={`Remove step ${index() + 1}`}
                    onClick={() => removeStep(index())}
                  >
                    ×
                  </button>
                </li>
              )}
            </For>
          </ol>
        </Show>
        <div class="mb-3 grid grid-cols-4 gap-1.5">
          <For each={MODIFIERS}>
            {(modifier) => (
              <button
                type="button"
                aria-pressed={ariaBool(step()[modifier])}
                onClick={() => setStep({ ...step(), [modifier]: !step()[modifier] })}
                class={[
                  'focusable h-11 cursor-pointer rounded-xs border border-solid text-[12px] font-semibold',
                  {
                    'border-accentink/70 bg-accent/35 text-white': step()[modifier],
                    'border-line2 bg-raised text-ink': !step()[modifier],
                  },
                ]}
              >
                {MODIFIER_LABELS[modifier]}
              </button>
            )}
          </For>
        </div>
        <KeyboardKeyPicker
          inputOnly
          selected={[step().key]}
          onSelect={(key) => setStep({ ...step(), key })}
        />
        <div class="mt-4 flex flex-wrap items-center justify-between gap-3">
          <span class="text-[12px] text-body">{formatMacroStep(step())}</span>
          <button
            ref={addStepEl}
            type="button"
            class="btn-ghost btn-sm"
            aria-disabled={stepsFull() ? 'true' : undefined}
            aria-describedby={stepsFull() ? stepsFullId : undefined}
            onClick={commitStep}
          >
            <span class="swap-inline">
              <span data-on={editingStep() === null}>Add step</span>
              <span data-on={editingStep() !== null}>Update step</span>
            </span>
          </button>
        </div>
        <button
          type="submit"
          class="btn-primary btn-lg mt-5 w-full"
          aria-describedby={problem() === null ? undefined : errorId}
        >
          Save macro
        </button>
        <MessageSlot
          errorId={errorId}
          error={error()}
          reserve={VALIDATION_ERRORS}
          attempt={attempt()}
          class="pt-2 text-[12px] text-meta"
        >
          {editingId() === null && props.preferences.macros.length >= MAX_KEYBOARD_MACROS
            ? MACROS_FULL
            : null}
        </MessageSlot>
      </form>
    </div>
  );
};

export default KeyboardMacrosEditor;
