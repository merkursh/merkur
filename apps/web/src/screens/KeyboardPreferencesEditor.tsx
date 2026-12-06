import { CUPERTINO_PORTRAIT_PROFILE } from '@merkur/keyboard';
import { TERMINAL_US_LAYOUT } from '@merkur/keyboard/layouts/terminal-us';
import {
  MAX_TOOLBAR_KEYS,
  TERMINAL_KEYBOARD_LAYER_IDS,
  type TerminalKeyboardLayerId,
} from '@merkur/shared';
import { animate } from 'motion';
import { type Component, createMemo, createSignal, For, flush, Show } from 'solid-js';
import HoldButton from '../components/HoldButton';
import Sheet from '../components/Sheet';
import ToggleSwitch from '../components/ToggleSwitch';
import { ariaBool } from '../lib/aria';
import { hintMotion, SURFACE_SPRING, springTransition } from '../lib/motion';
import { rovingFocus } from '../lib/roving-focus';
import {
  formatKeyboardDiagnostics,
  type KeyboardDiagnosticsSummary,
} from '../terminal/keyboard-diagnostics';
import {
  keyboardDiagnosticsSummary,
  resetKeyboardDiagnostics,
} from '../terminal/keyboard-diagnostics-store';
import {
  learnedKeyboardOffsetCount,
  resetKeyboardOffsets,
} from '../terminal/keyboard-offset-store';
import {
  addToolbarKey,
  DEFAULT_TERMINAL_KEYBOARD_LAYER_KEY_ORDER,
  DEFAULT_TOOLBAR_KEYS,
  DEFAULT_VIRTUAL_KEYBOARD_PREFERENCES,
  getToolbarKeyDefinition,
  isTouchKeyboardEligible,
  moveToolbarKey,
  removeToolbarKey,
  swapTerminalKeyboardLayerKeys,
  type ToolbarKeyId,
  type VirtualKeyboardPreferences,
} from '../terminal/virtual-keyboard';
import KeyboardKeyPicker from './KeyboardKeyPicker';
import KeyboardMacrosEditor from './KeyboardMacrosEditor';
import { VoiceModelRow } from './VoiceDictationPanel';

interface Props {
  readonly preferences: VirtualKeyboardPreferences;
  readonly onChange: (preferences: VirtualKeyboardPreferences) => void;
}

interface PointerDrag {
  readonly pointerId: number;
  readonly fromIndex: number;
  readonly startX: number;
  readonly startY: number;
  moved: boolean;
  targetIndex: number | null;
}

const DRAG_THRESHOLD_SQUARED = 36;
type KeyboardEditorKind = 'toolbar' | 'layout' | 'macros' | 'diagnostics';

const EDITOR_TITLE: Record<KeyboardEditorKind, string> = {
  toolbar: 'Quick Access',
  layout: 'Keyboard Layout',
  macros: 'Macros',
  diagnostics: 'Typing Diagnostics',
};

/** What a reset covers: everything here, the toolbar, or the layout. */
type ResetScope = 'all' | 'toolbar' | 'layout';

/** The fields a reset replaces, as they were before it and as it left them. */
type ResetFields = Partial<
  Pick<VirtualKeyboardPreferences, 'keyPreview' | 'toolbarKeys' | 'layerKeyOrder'>
>;

interface PendingUndo {
  readonly scope: ResetScope;
  readonly before: ResetFields;
  readonly after: ResetFields;
}

const TOOLBAR_ADDED_REASON_ID = 'keyboard-toolbar-added-reason';
const TOOLBAR_FULL_REASON_ID = 'keyboard-toolbar-full-reason';
const TOOLBAR_FULL_REASON = `Toolbar full, ${MAX_TOOLBAR_KEYS} of ${MAX_TOOLBAR_KEYS}`;

const KeyboardPreferencesEditor: Component<Props> = (props) => {
  // Typing diagnostics measure taps against the virtual keyboard, so they are
  // meaningless — and never populated — on a device that never shows one.
  const touchKeyboardEligible = isTouchKeyboardEligible();
  // Which editor the sheet shows outlives the sheet being open: it keeps
  // showing the one it was dismissed from while it slides away.
  const [editor, setEditor] = createSignal<KeyboardEditorKind>('toolbar');
  const [editorOpen, setEditorOpen] = createSignal(false);
  const [diagnostics, setDiagnostics] = createSignal(
    keyboardDiagnosticsSummary(CUPERTINO_PORTRAIT_PROFILE.tapDrift),
  );
  const [learnedKeys, setLearnedKeys] = createSignal(0);

  function refreshTypingStats(): void {
    setDiagnostics(keyboardDiagnosticsSummary(CUPERTINO_PORTRAIT_PROFILE.tapDrift));
    setLearnedKeys(learnedKeyboardOffsetCount());
  }
  const [activeLayer, setActiveLayer] = createSignal<TerminalKeyboardLayerId>('alpha');
  const [selectedLayerSlot, setSelectedLayerSlot] = createSignal<number | null>(null);
  const [layerDragFrom, setLayerDragFrom] = createSignal<number | null>(null);
  const [layerDragOver, setLayerDragOver] = createSignal<number | null>(null);
  const [selectedToolbarSlot, setSelectedToolbarSlot] = createSignal<number | null>(null);
  const [toolbarDragFrom, setToolbarDragFrom] = createSignal<number | null>(null);
  const [toolbarDragOver, setToolbarDragOver] = createSignal<number | null>(null);
  let layerDrag: PointerDrag | null = null;
  let toolbarDrag: PointerDrag | null = null;
  let toolbarSlotsEl!: HTMLUListElement;
  let layerSlotsEl!: HTMLDivElement;
  let addKeysHeadingEl: HTMLHeadingElement | undefined;
  let manageMacrosEl: HTMLButtonElement | undefined;
  /** Whether the macros editor was entered from Quick Access, which is then its way back. */
  const [macrosFromToolbar, setMacrosFromToolbar] = createSignal(false);
  const [copyState, setCopyState] = createSignal<'idle' | 'copied' | 'failed'>('idle');

  /**
   * One live region on the card and one in the sheet: the card is inert under
   * the open sheet, so what the sheet does is said inside it.
   */
  const [cardStatus, setCardStatus] = createSignal('');
  const [sheetStatus, setSheetStatus] = createSignal('');
  /** Written after an empty flush, so the same words twice are heard twice. */
  function announce(where: 'card' | 'sheet', message: string): void {
    const write = where === 'card' ? setCardStatus : setSheetStatus;
    write('');
    flush();
    write(message);
  }
  const announceInSheet = (message: string): void => announce('sheet', message);

  /**
   * A reset is one press, so it can be taken back: the fields it replaced are
   * kept until anything else changes them, and Undo puts them back. Compared by
   * value, because the saved preferences come back as a fresh object.
   */
  const [undo, setUndo] = createSignal<PendingUndo | null>(null);
  function undoable(scope: ResetScope): boolean {
    const pending = undo();
    return pending !== null && pending.scope === scope && fieldsHold(pending.after);
  }
  function fieldsHold(fields: ResetFields): boolean {
    const current = props.preferences;
    return (
      (fields.keyPreview === undefined || fields.keyPreview === current.keyPreview) &&
      (fields.toolbarKeys === undefined || sameKeys(fields.toolbarKeys, current.toolbarKeys)) &&
      (fields.layerKeyOrder === undefined ||
        TERMINAL_KEYBOARD_LAYER_IDS.every((layerId) =>
          sameKeys(fields.layerKeyOrder?.[layerId] ?? [], current.layerKeyOrder[layerId]),
        ))
    );
  }
  function resetFields(scope: ResetScope, after: ResetFields, message: string): void {
    const current = props.preferences;
    // The fields this reset changes, as they were: what Undo puts back.
    const before: { -readonly [Field in keyof ResetFields]: ResetFields[Field] } = {};
    if (after.keyPreview !== undefined) before.keyPreview = current.keyPreview;
    if (after.toolbarKeys !== undefined) before.toolbarKeys = current.toolbarKeys;
    if (after.layerKeyOrder !== undefined) before.layerKeyOrder = current.layerKeyOrder;
    update(after);
    setUndo({ scope, before, after });
    setSelectedToolbarSlot(null);
    setSelectedLayerSlot(null);
    clearToolbarDrag();
    clearLayerDrag();
    announce(scope === 'all' ? 'card' : 'sheet', message);
  }
  function undoReset(scope: ResetScope): void {
    const pending = undo();
    if (pending === null || pending.scope !== scope || !fieldsHold(pending.after)) return;
    update(pending.before);
    setUndo(null);
    announce(scope === 'all' ? 'card' : 'sheet', 'Your arrangement is back');
  }

  const layer = createMemo(() => {
    const resolved = TERMINAL_US_LAYOUT.layers[activeLayer()];
    if (resolved === undefined) throw new Error(`Missing keyboard layer ${activeLayer()}`);
    return resolved;
  });

  /**
   * The toolbar's keys by id. The list is keyed on the ids, which are strings
   * and so equal across every change, and each row resolves its own label: a
   * definition built per call (a macro's) is a new object every time, and a
   * list keyed on those remounted every macro's row, and the focus in it, on
   * any change at all.
   */
  const toolbarIds = createMemo(() =>
    props.preferences.toolbarKeys.filter(
      (key) => getToolbarKeyDefinition(key, props.preferences.macros) !== undefined,
    ),
  );
  const toolbarLabel = (key: string): string =>
    getToolbarKeyDefinition(key, props.preferences.macros)?.label ?? key;
  const toolbarFull = (): boolean => props.preferences.toolbarKeys.length >= MAX_TOOLBAR_KEYS;

  const toolbarCustomized = createMemo(
    () => !sameKeys(props.preferences.toolbarKeys, DEFAULT_TOOLBAR_KEYS),
  );

  const layoutCustomized = createMemo(() =>
    TERMINAL_KEYBOARD_LAYER_IDS.some(
      (layerId) =>
        !sameKeys(
          props.preferences.layerKeyOrder[layerId],
          DEFAULT_TERMINAL_KEYBOARD_LAYER_KEY_ORDER[layerId],
        ),
    ),
  );

  const keyboardCustomized = createMemo(
    () =>
      props.preferences.keyPreview !== DEFAULT_VIRTUAL_KEYBOARD_PREFERENCES.keyPreview ||
      toolbarCustomized() ||
      layoutCustomized(),
  );

  function update(next: Partial<VirtualKeyboardPreferences>): void {
    props.onChange({ ...props.preferences, ...next });
  }

  function swapLayerSlots(fromIndex: number, toIndex: number): void {
    const next = swapTerminalKeyboardLayerKeys(
      props.preferences.layerKeyOrder,
      activeLayer(),
      fromIndex,
      toIndex,
    );
    if (next === props.preferences.layerKeyOrder) return;
    // The slots stay where they are and their labels trade places, so each of
    // the two settles in from where the other one's key came from.
    const from = layerSlotsEl.querySelector<HTMLElement>(
      `[data-keyboard-layer-slot="${fromIndex}"]`,
    );
    const to = layerSlotsEl.querySelector<HTMLElement>(`[data-keyboard-layer-slot="${toIndex}"]`);
    const origins = new Map<HTMLElement, DOMRect>();
    if (from !== null && to !== null) {
      origins.set(from, to.getBoundingClientRect());
      origins.set(to, from.getBoundingClientRect());
    }
    update({ layerKeyOrder: next });
    settleFrom(origins);
  }

  function selectLayerSlot(index: number): void {
    const selected = selectedLayerSlot();
    if (selected === null) {
      setSelectedLayerSlot(index);
      announce('sheet', `Picked up ${layerSlotLabel(index)}. Choose a slot to swap it with.`);
      return;
    }
    setSelectedLayerSlot(null);
    if (selected === index) return;
    const moved = layerSlotLabel(selected);
    const other = layerSlotLabel(index);
    swapLayerSlots(selected, index);
    announce('sheet', `Swapped ${moved} and ${other}`);
  }

  function layerSlotLabel(index: number): string {
    const key = props.preferences.layerKeyOrder[activeLayer()][index];
    return key === undefined ? `slot ${index + 1}` : (TERMINAL_US_LAYOUT.keys[key]?.label ?? key);
  }

  function beginLayerDrag(index: number, event: PointerEvent): void {
    if (event.button > 0) return;
    layerDrag = {
      pointerId: event.pointerId,
      fromIndex: index,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      targetIndex: index,
    };
    try {
      const target = event.currentTarget;
      if (target instanceof Element) target.setPointerCapture(event.pointerId);
    } catch {
      // A very short touch can finish before capture is established.
    }
  }

  function moveLayerDrag(event: PointerEvent): void {
    const drag = layerDrag;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    const deltaX = event.clientX - drag.startX;
    const deltaY = event.clientY - drag.startY;
    if (!drag.moved && deltaX * deltaX + deltaY * deltaY < DRAG_THRESHOLD_SQUARED) return;
    if (!drag.moved) {
      drag.moved = true;
      setSelectedLayerSlot(null);
      setLayerDragFrom(drag.fromIndex);
    }
    event.preventDefault();
    const target = document
      .elementFromPoint(event.clientX, event.clientY)
      ?.closest<HTMLElement>('[data-keyboard-layer-slot]');
    const targetIndex =
      target?.dataset.keyboardLayer === activeLayer()
        ? parseSlot(target.dataset.keyboardLayerSlot)
        : null;
    drag.targetIndex = targetIndex;
    setLayerDragOver(targetIndex);
  }

  function finishLayerDrag(event: PointerEvent): void {
    const drag = layerDrag;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    if (drag.moved) {
      if (drag.targetIndex !== null) swapLayerSlots(drag.fromIndex, drag.targetIndex);
    } else {
      selectLayerSlot(drag.fromIndex);
    }
    releasePointer(event);
    clearLayerDrag();
  }

  function clearLayerDrag(): void {
    layerDrag = null;
    setLayerDragFrom(null);
    setLayerDragOver(null);
  }

  function moveToolbarSlots(fromIndex: number, toIndex: number): void {
    const next = moveToolbarKey(props.preferences.toolbarKeys, fromIndex, toIndex);
    if (next === props.preferences.toolbarKeys) return;
    // The keys themselves are reordered, so each one settles in from where it
    // was: the one that moved, and every neighbour it pushed along.
    const origins = new Map<HTMLElement, DOMRect>();
    for (const slot of toolbarSlotsEl.querySelectorAll<HTMLElement>('[data-toolbar-editor-slot]')) {
      origins.set(slot, slot.getBoundingClientRect());
    }
    update({ toolbarKeys: next });
    settleFrom(origins);
  }

  function selectToolbarSlot(index: number): void {
    const selected = selectedToolbarSlot();
    if (selected === null) {
      setSelectedToolbarSlot(index);
      const key = toolbarIds()[index];
      if (key !== undefined) {
        announce(
          'sheet',
          `Moving ${toolbarLabel(key)}. Choose its place, or use the arrow keys. Escape cancels.`,
        );
      }
      return;
    }
    setSelectedToolbarSlot(null);
    if (selected === index) return;
    moveToolbarSlotKeepingFocus(selected, index);
  }

  /**
   * Moves a key and keeps the keyboard on it: the rows are keyed, so the moved
   * key's own button is focused again once its row has reached its new place
   * (moving a node in the document can drop the focus it held).
   */
  function moveToolbarSlotKeepingFocus(fromIndex: number, toIndex: number): void {
    const key = toolbarIds()[fromIndex];
    moveToolbarSlots(fromIndex, toIndex);
    if (key === undefined) return;
    flush();
    toolbarSlotsEl
      .querySelector<HTMLElement>(`[data-toolbar-editor-slot="${toIndex}"] [data-toolbar-move]`)
      ?.focus();
    announce(
      'sheet',
      `${toolbarLabel(key)} moved to position ${toIndex + 1} of ${toolbarIds().length}`,
    );
  }

  /**
   * With a key picked up, Left and Right carry it one place along and it stays
   * picked up, so a run of presses walks it to where it goes. Captured ahead of
   * the grid's own arrows, which move focus only when nothing is picked up.
   */
  function onToolbarKeyDown(event: KeyboardEvent): void {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const selected = selectedToolbarSlot();
    if (selected === null || !(event.target instanceof HTMLElement)) return;
    if (!event.target.matches('[data-toolbar-move]')) return;
    const slot = parseSlot(
      event.target.closest<HTMLElement>('[data-toolbar-editor-slot]')?.dataset.toolbarEditorSlot,
    );
    if (slot !== selected) return;
    event.preventDefault();
    event.stopPropagation();
    const target = selected + (event.key === 'ArrowRight' ? 1 : -1);
    if (target < 0 || target >= toolbarIds().length) return;
    setSelectedToolbarSlot(target);
    moveToolbarSlotKeepingFocus(selected, target);
  }

  /** Escape puts down a picked-up key before it closes the sheet. */
  function cancelPendingMove(): boolean {
    if (selectedToolbarSlot() === null && selectedLayerSlot() === null) return false;
    setSelectedToolbarSlot(null);
    setSelectedLayerSlot(null);
    announce('sheet', 'Move cancelled');
    return true;
  }

  function beginToolbarDrag(index: number, event: PointerEvent): void {
    if (event.button > 0) return;
    toolbarDrag = {
      pointerId: event.pointerId,
      fromIndex: index,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      targetIndex: index,
    };
    try {
      const target = event.currentTarget;
      if (target instanceof Element) target.setPointerCapture(event.pointerId);
    } catch {
      // A very short touch can finish before capture is established.
    }
  }

  function moveToolbarDrag(event: PointerEvent): void {
    const drag = toolbarDrag;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    const deltaX = event.clientX - drag.startX;
    const deltaY = event.clientY - drag.startY;
    if (!drag.moved && deltaX * deltaX + deltaY * deltaY < DRAG_THRESHOLD_SQUARED) return;
    if (!drag.moved) {
      drag.moved = true;
      setSelectedToolbarSlot(null);
      setToolbarDragFrom(drag.fromIndex);
    }
    event.preventDefault();
    const target = document
      .elementFromPoint(event.clientX, event.clientY)
      ?.closest<HTMLElement>('[data-toolbar-editor-slot]');
    const targetIndex = parseSlot(target?.dataset.toolbarEditorSlot);
    drag.targetIndex = targetIndex;
    setToolbarDragOver(targetIndex);
  }

  function finishToolbarDrag(event: PointerEvent): void {
    const drag = toolbarDrag;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    if (drag.moved) {
      if (drag.targetIndex !== null) moveToolbarSlots(drag.fromIndex, drag.targetIndex);
    } else {
      selectToolbarSlot(drag.fromIndex);
    }
    releasePointer(event);
    clearToolbarDrag();
  }

  function clearToolbarDrag(): void {
    toolbarDrag = null;
    setToolbarDragFrom(null);
    setToolbarDragOver(null);
  }

  function addQuickKey(value: string): void {
    const definition = getToolbarKeyDefinition(value, props.preferences.macros);
    if (definition === undefined) return;
    const next = addToolbarKey(
      props.preferences.toolbarKeys,
      definition.id,
      props.preferences.macros,
    );
    if (next === props.preferences.toolbarKeys) return;
    update({ toolbarKeys: next });
    announce('sheet', `Added ${definition.label}`);
  }

  /**
   * Removing a key removes the row its × had focus in, so focus moves to the
   * × now at that place, else the one before it, else the heading of the keys
   * to add.
   */
  function removeQuickKey(key: ToolbarKeyId, index: number): void {
    const label = toolbarLabel(key);
    const next = removeToolbarKey(props.preferences.toolbarKeys, key);
    setSelectedToolbarSlot(null);
    if (next === props.preferences.toolbarKeys) return;
    update({ toolbarKeys: next });
    flush();
    const remove = (at: number): HTMLElement | null =>
      toolbarSlotsEl.querySelector<HTMLElement>(
        `[data-toolbar-editor-slot="${at}"] [data-toolbar-remove]`,
      );
    (remove(index) ?? remove(index - 1) ?? addKeysHeadingEl)?.focus();
    announce('sheet', `Removed ${label} from toolbar`);
  }

  function openEditor(kind: KeyboardEditorKind): void {
    setMacrosFromToolbar(false);
    setCopyState('idle');
    setEditor(kind);
    setEditorOpen(true);
  }

  /**
   * Quick Access hands over to the macros editor in the same sheet. The
   * content changes under the button that asked, so focus goes to the top of
   * the new content, and the header offers the way back.
   */
  function manageMacros(): void {
    setMacrosFromToolbar(true);
    setSelectedToolbarSlot(null);
    setEditor('macros');
    flush();
    document.querySelector<HTMLElement>('[data-macros-intro]')?.focus();
  }

  function backToToolbar(): void {
    setMacrosFromToolbar(false);
    setEditor('toolbar');
    flush();
    manageMacrosEl?.focus();
  }

  async function copyDiagnostics(): Promise<void> {
    try {
      if (navigator.clipboard === undefined) throw new Error('No clipboard');
      await navigator.clipboard.writeText(formatKeyboardDiagnostics(diagnostics()));
      setCopyState('copied');
      announce('sheet', 'Copied typing diagnostics');
    } catch {
      setCopyState('failed');
      announce('sheet', 'Could not copy: this browser refused access to the clipboard');
    }
  }

  function chooseLayer(layerId: TerminalKeyboardLayerId): void {
    setActiveLayer(layerId);
    setSelectedLayerSlot(null);
    clearLayerDrag();
  }

  function dismissEditor(): void {
    setSelectedToolbarSlot(null);
    setSelectedLayerSlot(null);
    clearToolbarDrag();
    clearLayerDrag();
    setEditorOpen(false);
  }

  return (
    <section aria-label="Keyboard">
      <div class="pref-group">
        <div class="pref-row">
          <span class="min-w-0 flex-1">
            <span class="pref-name">Key preview</span>
            <span class="pref-sub">Native-style keycap on touch</span>
          </span>
          <ToggleSwitch
            label="Key preview"
            checked={props.preferences.keyPreview}
            onChange={(next) => update({ keyPreview: next })}
          />
        </div>

        <button
          type="button"
          data-keyboard-settings-open="toolbar"
          onClick={() => openEditor('toolbar')}
          class="pref-row focusable-inset cursor-pointer active:bg-lifted"
        >
          <span class="min-w-0 flex-1">
            <span class="pref-name">Quick-access toolbar</span>
            <span class="pref-sub">
              {toolbarCustomized() ? 'Customized' : 'Default'} ·{' '}
              {props.preferences.toolbarKeys.length} keys
            </span>
          </span>
          <span aria-hidden="true" class="text-[21px] font-light leading-none text-white/25">
            ›
          </span>
        </button>

        <button
          type="button"
          data-keyboard-settings-open="layout"
          onClick={() => openEditor('layout')}
          class="pref-row focusable-inset cursor-pointer active:bg-lifted"
        >
          <span class="min-w-0 flex-1">
            <span class="pref-name">Keyboard layout</span>
            <span class="pref-sub">US · {layoutCustomized() ? 'Customized' : 'Default'}</span>
          </span>
          <span aria-hidden="true" class="text-[21px] font-light leading-none text-white/25">
            ›
          </span>
        </button>

        <button
          type="button"
          data-keyboard-settings-open="macros"
          onClick={() => openEditor('macros')}
          class="pref-row focusable-inset cursor-pointer active:bg-lifted"
        >
          <span class="min-w-0 flex-1">
            <span class="pref-name">Macros</span>
            <span class="pref-sub">
              {props.preferences.macros.length === 0
                ? 'Named shortcuts for one-tap actions'
                : `${props.preferences.macros.length} saved`}
            </span>
          </span>
          <span aria-hidden="true" class="text-[21px] font-light leading-none text-white/25">
            ›
          </span>
        </button>

        <Show when={touchKeyboardEligible}>
          <button
            type="button"
            data-keyboard-settings-open="diagnostics"
            onClick={() => {
              refreshTypingStats();
              openEditor('diagnostics');
            }}
            class="pref-row focusable-inset cursor-pointer active:bg-lifted"
          >
            <span class="min-w-0 flex-1">
              <span class="pref-name">Typing diagnostics</span>
              <span class="pref-sub">{diagnosticsStatus(diagnostics(), learnedKeys())}</span>
            </span>
            <span aria-hidden="true" class="text-[21px] font-light leading-none text-white/25">
              ›
            </span>
          </button>
          <VoiceModelRow />
        </Show>

        {/* Always here, so the row never vanishes from under the press that
            used it: with nothing to restore it says so and takes no press. */}
        <div class="pref-row min-h-[44px] p-0">
          <ResetControl
            customized={keyboardCustomized()}
            label="Restore defaults"
            defaultLabel="Using defaults"
            undoable={undoable('all')}
            undoLabel="Undo restore defaults"
            undoClass="mr-[10px]"
            class="focusable-inset min-h-[44px] flex-1 cursor-pointer self-stretch rounded-[inherit] border-none bg-transparent px-[14px] text-left text-[13px] font-medium text-accentink active:bg-lifted aria-disabled:(cursor-default text-meta active:bg-transparent)"
            align="start"
            onReset={() =>
              resetFields(
                'all',
                {
                  keyPreview: DEFAULT_VIRTUAL_KEYBOARD_PREFERENCES.keyPreview,
                  toolbarKeys: DEFAULT_TOOLBAR_KEYS,
                  layerKeyOrder: DEFAULT_TERMINAL_KEYBOARD_LAYER_KEY_ORDER,
                },
                'Keyboard defaults restored',
              )
            }
            onUndo={() => undoReset('all')}
          />
        </div>
      </div>
      <p class="sr-only" role="status">
        {cardStatus()}
      </p>

      <Sheet
        open={editorOpen()}
        title={EDITOR_TITLE[editor()]}
        onDismiss={dismissEditor}
        onEscape={cancelPendingMove}
        back={
          editor() === 'macros' && macrosFromToolbar()
            ? { label: 'Back', onBack: backToToolbar }
            : undefined
        }
      >
        <p class="sr-only" role="status">
          {sheetStatus()}
        </p>
        <Show when={editor() === 'toolbar'}>
          <div class="mx-auto w-full max-w-[680px]">
            <div class="flex items-center justify-between gap-3 pb-4">
              <p class="text-[12px] leading-[1.55] text-meta">
                Drag keys, or tap two keys to reorder them. With a key picked up, the arrow keys
                move it.
              </p>
              {/* Reversed, so Undo appears to the left and Reset stays put. */}
              <span class="flex shrink-0 flex-row-reverse items-center gap-2">
                <ResetControl
                  customized={toolbarCustomized()}
                  label="Reset"
                  defaultLabel="Default"
                  undoable={undoable('toolbar')}
                  undoLabel="Undo toolbar reset"
                  class="btn-ghost btn-sm"
                  align="center"
                  onReset={() =>
                    resetFields(
                      'toolbar',
                      { toolbarKeys: DEFAULT_TOOLBAR_KEYS },
                      'Toolbar reset to its defaults',
                    )
                  }
                  onUndo={() => undoReset('toolbar')}
                />
              </span>
            </div>

            <div>
              {/* The keys and their × are one Tab stop, walked by the arrows. */}
              <div ref={rovingFocus({ axis: 'grid' })}>
                <ul
                  ref={(element) => {
                    toolbarSlotsEl = element;
                    element.addEventListener('keydown', onToolbarKeyDown, true);
                  }}
                  class="m-0 flex min-h-15 max-w-full list-none flex-wrap gap-1.5 rounded-md bg-sunken p-2"
                  aria-label="Quick-access key order"
                >
                  <For each={toolbarIds()}>
                    {(key, index) => {
                      const label = (): string => toolbarLabel(key);
                      return (
                        <li
                          data-toolbar-editor-slot={index()}
                          class={[
                            'flex h-11 min-w-15 shrink-0 select-none items-center rounded-xs border border-solid text-[12px] font-semibold shadow-[0_1px_0_rgba(0,0,0,0.7)] transition-[background-color,border-color,opacity,transform]',
                            {
                              'border-accentink/70 bg-accent/35 text-white':
                                selectedToolbarSlot() === index() || toolbarDragOver() === index(),
                              'border-white/8 bg-raised text-white/85':
                                selectedToolbarSlot() !== index() && toolbarDragOver() !== index(),
                              'scale-[0.97] opacity-50': toolbarDragFrom() === index(),
                            },
                          ]}
                        >
                          <button
                            type="button"
                            data-roving-item=""
                            data-toolbar-move=""
                            aria-label={`Move ${label()}`}
                            aria-pressed={ariaBool(selectedToolbarSlot() === index())}
                            onPointerDown={(event) => beginToolbarDrag(index(), event)}
                            onPointerMove={moveToolbarDrag}
                            onPointerUp={finishToolbarDrag}
                            onPointerCancel={clearToolbarDrag}
                            onLostPointerCapture={clearToolbarDrag}
                            onClick={(event) => {
                              if (event.detail === 0) selectToolbarSlot(index());
                            }}
                            class="focusable-inset flex h-full flex-1 cursor-pointer touch-none items-center justify-center rounded-l-sm border-none bg-transparent px-2 text-inherit"
                          >
                            <span>{label()}</span>
                          </button>
                          {/* A glyph a finger can hit: 44px wide on a coarse pointer
                            (the row is already 44px tall), in the control colour. */}
                          <button
                            type="button"
                            data-roving-item=""
                            data-toolbar-remove=""
                            aria-label={`Remove ${label()} from toolbar`}
                            onPointerDown={(event) => event.stopPropagation()}
                            onClick={(event) => {
                              event.stopPropagation();
                              removeQuickKey(key, index());
                            }}
                            class="focusable grid h-8 w-7 cursor-pointer place-items-center rounded-xs border-none bg-transparent text-[16px] text-meta hover:text-ink [@media(pointer:coarse)]:h-full [@media(pointer:coarse)]:w-11"
                          >
                            ×
                          </button>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </div>

              <Show when={props.preferences.toolbarKeys.length === 0}>
                <p class="py-3 text-center text-[12px] text-meta">
                  Tap a key below to build your toolbar.
                </p>
              </Show>
              <div class="mt-5 mb-3 flex items-center justify-between gap-3">
                <h3
                  ref={addKeysHeadingEl}
                  tabindex="-1"
                  class="rounded-xs text-[13px] font-semibold text-ink focusable"
                >
                  Add keys
                </h3>
                <span class="text-[12px] text-meta">
                  {props.preferences.toolbarKeys.length} / {MAX_TOOLBAR_KEYS}
                </span>
              </div>
              <KeyboardKeyPicker
                selected={props.preferences.toolbarKeys}
                onSelect={addQuickKey}
                unavailableReason={toolbarFull() ? TOOLBAR_FULL_REASON : undefined}
              />
              <div class="mt-5">
                <h3 class="mb-3 text-[13px] font-semibold text-ink">Macros</h3>
                <span id={TOOLBAR_ADDED_REASON_ID} hidden>
                  Already in toolbar
                </span>
                <span id={TOOLBAR_FULL_REASON_ID} hidden>
                  {TOOLBAR_FULL_REASON}
                </span>
                <div class="flex flex-wrap gap-1.5">
                  <For each={props.preferences.macros}>
                    {(macro) => {
                      // A macro already there, or no room: still reachable, and says why.
                      const reason = (): string | undefined =>
                        props.preferences.toolbarKeys.includes(macro.id)
                          ? TOOLBAR_ADDED_REASON_ID
                          : toolbarFull()
                            ? TOOLBAR_FULL_REASON_ID
                            : undefined;
                      return (
                        <button
                          type="button"
                          class="btn-ghost btn-sm"
                          aria-disabled={reason() === undefined ? undefined : 'true'}
                          aria-describedby={reason()}
                          onClick={() => {
                            if (reason() === undefined) addQuickKey(macro.id);
                          }}
                        >
                          {macro.name}
                        </button>
                      );
                    }}
                  </For>
                </div>
                <button
                  ref={manageMacrosEl}
                  type="button"
                  class="btn-ghost btn-sm mt-3"
                  onClick={manageMacros}
                >
                  Manage macros
                </button>
              </div>
            </div>
          </div>
        </Show>

        <Show when={editor() === 'macros'}>
          <KeyboardMacrosEditor
            preferences={props.preferences}
            onChange={props.onChange}
            announce={announceInSheet}
          />
        </Show>

        <Show when={editor() === 'layout'}>
          <div class="mx-auto w-full max-w-[680px]">
            <div class="flex items-center justify-between gap-3 pb-4">
              <p class="text-[12px] leading-[1.55] text-meta">
                Drag a key, or tap two slots to swap them.
              </p>
              <span class="flex shrink-0 flex-row-reverse items-center gap-2">
                <ResetControl
                  customized={layoutCustomized()}
                  label="Reset all"
                  defaultLabel="Default"
                  undoable={undoable('layout')}
                  undoLabel="Undo layout reset"
                  class="btn-ghost btn-sm"
                  align="center"
                  onReset={() =>
                    resetFields(
                      'layout',
                      { layerKeyOrder: DEFAULT_TERMINAL_KEYBOARD_LAYER_KEY_ORDER },
                      'Every layer reset to its defaults',
                    )
                  }
                  onUndo={() => undoReset('layout')}
                />
              </span>
            </div>

            {/* The layers are tabs over one panel of slots: one Tab stop each,
                the arrows choosing as they move. The chosen segment is lifted
                onto its own edge; a faint fill alone did not read as chosen. */}
            <div
              role="tablist"
              aria-label="Keyboard layers"
              class="mb-4 grid grid-cols-4 gap-1 rounded-md border border-solid border-edge p-1"
              ref={rovingFocus({
                axis: 'horizontal',
                onMove: (item) => {
                  const next = TERMINAL_KEYBOARD_LAYER_IDS.find(
                    (layerId) => item.id === `keyboard-layer-tab-${layerId}`,
                  );
                  if (next !== undefined) chooseLayer(next);
                },
              })}
            >
              <For each={TERMINAL_KEYBOARD_LAYER_IDS}>
                {(layerId) => (
                  <button
                    type="button"
                    role="tab"
                    id={`keyboard-layer-tab-${layerId}`}
                    aria-selected={ariaBool(activeLayer() === layerId)}
                    aria-controls="keyboard-layer-panel"
                    onClick={() => chooseLayer(layerId)}
                    class={[
                      'focusable cursor-pointer rounded-sm border border-solid py-2 text-[12px] font-semibold capitalize transition-colors [@media(pointer:coarse)]:min-h-11',
                      {
                        'border-edge bg-lifted text-ink': activeLayer() === layerId,
                        'border-transparent bg-transparent text-meta': activeLayer() !== layerId,
                      },
                    ]}
                  >
                    {layerLabel(layerId)}
                  </button>
                )}
              </For>
            </div>

            <div
              role="tabpanel"
              id="keyboard-layer-panel"
              aria-labelledby={`keyboard-layer-tab-${activeLayer()}`}
              ref={rovingFocus({ axis: 'grid' })}
            >
              <div ref={layerSlotsEl} class="m-0 rounded-md border-0 bg-sunken px-2 py-2">
                <For each={layer().rows}>
                  {(row, rowIndex) => {
                    const firstIndex = rowStartIndex(layer().rows, rowIndex());
                    return (
                      <div class="relative mb-1.5 h-10 last:mb-0">
                        <For each={row.keys}>
                          {(placement, placementIndex) => {
                            const slotIndex = firstIndex + placementIndex();
                            const keyId = () =>
                              props.preferences.layerKeyOrder[activeLayer()][slotIndex] ??
                              placement.key;
                            const label = () => TERMINAL_US_LAYOUT.keys[keyId()]?.label ?? keyId();
                            return (
                              <button
                                type="button"
                                data-roving-item=""
                                aria-label={`${label()} keyboard slot`}
                                aria-pressed={ariaBool(selectedLayerSlot() === slotIndex)}
                                data-keyboard-layer={activeLayer()}
                                data-keyboard-layer-slot={slotIndex}
                                onPointerDown={(event) => beginLayerDrag(slotIndex, event)}
                                onPointerMove={moveLayerDrag}
                                onPointerUp={finishLayerDrag}
                                onPointerCancel={clearLayerDrag}
                                onLostPointerCapture={clearLayerDrag}
                                onKeyDown={(event) => {
                                  if (event.key !== 'Enter' && event.key !== ' ') return;
                                  event.preventDefault();
                                  selectLayerSlot(slotIndex);
                                }}
                                class={[
                                  'focusable absolute top-0 grid h-10 cursor-pointer touch-none select-none place-items-center overflow-hidden rounded-xs border px-1 text-[12px] font-semibold shadow-[0_1px_0_rgba(0,0,0,0.7)] transition-[background-color,border-color,opacity,transform]',
                                  {
                                    'border-accentink/70 bg-accent/35 text-white':
                                      selectedLayerSlot() === slotIndex ||
                                      layerDragOver() === slotIndex,
                                    'border-white/8 bg-sunken text-white/85':
                                      selectedLayerSlot() !== slotIndex &&
                                      layerDragOver() !== slotIndex,
                                    'scale-[0.97] opacity-45': layerDragFrom() === slotIndex,
                                  },
                                ]}
                                style={slotStyle(
                                  placement.column,
                                  placement.span ?? 1,
                                  layer().columns,
                                )}
                              >
                                {label()}
                              </button>
                            );
                          }}
                        </For>
                      </div>
                    );
                  }}
                </For>
              </div>
            </div>
          </div>
        </Show>

        <Show when={touchKeyboardEligible && editor() === 'diagnostics'}>
          <div class="mx-auto w-full max-w-[680px]">
            <p class="pb-4 text-[12px] leading-[1.55] text-meta">
              Measured from ordinary typing on this device, including the taps you correct, and used
              to re-centre each key on where you actually hit it. The line you are typing is held
              only until it ends; what is kept is running totals per key — no keystroke order and no
              text — so this cannot reconstruct anything you typed.
            </p>
            <pre class="overflow-x-auto rounded-md border border-solid border-line2 bg-sunken px-4 py-3 font-mono text-[11px] leading-[17px] text-body">
              {formatKeyboardDiagnostics(diagnostics())}
            </pre>
            <div class="flex gap-3 pt-4">
              <button
                type="button"
                onClick={() => void copyDiagnostics()}
                onBlur={() => setCopyState('idle')}
                class="btn-ghost btn-lg flex-1"
              >
                <span class="swap-inline">
                  <span data-on={copyState() === 'idle'}>Copy</span>
                  <span data-on={copyState() === 'copied'}>Copied</span>
                  <span data-on={copyState() === 'failed'}>Copy failed</span>
                </span>
              </button>
              {/* What this erases is what typing taught the keyboard, and it
                  takes time to learn again, so it is held, not tapped. */}
              <HoldButton
                label="Hold to reset typing data"
                class="btn-danger btn-lg flex-1"
                onConfirm={() => {
                  resetKeyboardDiagnostics();
                  resetKeyboardOffsets();
                  refreshTypingStats();
                  announce('sheet', 'Typing data reset');
                }}
              >
                Hold to reset typing data
              </HoldButton>
            </div>
          </div>
        </Show>
      </Sheet>
    </section>
  );
};

/**
 * Each key settles into its new place from where it was, on the spring a
 * surface lands with, instead of the arrangement changing in one frame.
 *
 * Measured once the reorder has reached the document, before it is painted,
 * so the first frame of the new order already draws every key where it came
 * from. The slots carry a CSS transition on `transform` for the drag states,
 * which the animation overrides while it runs; the inline transform it leaves
 * is cleared after, or it would outrank those states on the next drag.
 */
function settleFrom(origins: ReadonlyMap<HTMLElement, DOMRect>): void {
  if (origins.size === 0) return;
  requestAnimationFrame(() => {
    for (const [slot, was] of origins) {
      if (!slot.isConnected) continue;
      const now = slot.getBoundingClientRect();
      const dx = was.left - now.left;
      const dy = was.top - now.top;
      if (dx === 0 && dy === 0) continue;
      const settle = animate(slot, { x: [dx, 0], y: [dy, 0] }, springTransition(SURFACE_SPRING));
      hintMotion([slot], settle, 'transform');
      const release = (): void => {
        slot.style.transform = '';
      };
      settle.finished.then(release, release);
    }
  });
}

/**
 * A reset and the way back from it. The reset stays where it is in both states,
 * named "Reset" while there is something to reset and with its done label (and
 * no press) once there is not, so the press that used it never loses its
 * control; Undo appears beside it until anything else changes what it reset,
 * and handing focus back to the reset when it goes.
 */
const ResetControl: Component<{
  readonly customized: boolean;
  readonly label: string;
  readonly defaultLabel: string;
  readonly undoable: boolean;
  readonly undoLabel: string;
  readonly undoClass?: string;
  readonly class: string;
  /** Where the label sits in its cell: a full-row control reads from the left. */
  readonly align: 'start' | 'center';
  onReset(): void;
  onUndo(): void;
}> = (props) => {
  let resetEl!: HTMLButtonElement;
  return (
    <>
      <button
        ref={resetEl}
        type="button"
        aria-disabled={props.customized ? undefined : 'true'}
        onClick={() => {
          if (props.customized) props.onReset();
        }}
        class={props.class}
      >
        <span class={['swap-inline', { 'justify-items-start': props.align === 'start' }]}>
          <span data-on={props.customized}>{props.label}</span>
          <span data-on={!props.customized}>{props.defaultLabel}</span>
        </span>
      </button>
      <Show when={props.undoable}>
        <button
          type="button"
          class={['btn-quiet btn-sm', props.undoClass]}
          aria-label={props.undoLabel}
          onClick={() => {
            props.onUndo();
            flush();
            resetEl.focus();
          }}
        >
          Undo
        </button>
      </Show>
    </>
  );
};

function sameKeys(left: readonly string[], right: readonly string[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function rowStartIndex(
  rows: readonly { readonly keys: readonly unknown[] }[],
  rowIndex: number,
): number {
  let result = 0;
  for (let index = 0; index < rowIndex; index += 1) result += rows[index]?.keys.length ?? 0;
  return result;
}

function slotStyle(
  column: number,
  span: number,
  columns: number,
): { readonly left: string; readonly width: string } {
  return {
    left: `calc(${(column / columns) * 100}% + 2px)`,
    width: `calc(${(span / columns) * 100}% - 4px)`,
  };
}

function parseSlot(value: string | undefined): number | null {
  if (value === undefined || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function releasePointer(event: PointerEvent): void {
  try {
    const target = event.currentTarget;
    if (target instanceof Element && target.hasPointerCapture(event.pointerId)) {
      target.releasePointerCapture(event.pointerId);
    }
  } catch {
    // Pointer capture is already implicitly released after pointerup.
  }
}

function layerLabel(layerId: TerminalKeyboardLayerId): string {
  if (layerId === 'alpha') return 'ABC';
  if (layerId === 'numbers') return '123';
  if (layerId === 'symbols') return '#+=';
  return 'PC';
}

function diagnosticsStatus(summary: KeyboardDiagnosticsSummary, learnedKeys: number): string {
  if (summary.taps === 0) return 'No taps measured yet — type normally, then look here';
  return `${summary.taps} taps · ${learnedKeys} keys re-centred · p50 travel ${summary.driftPx.p50.toFixed(1)}px`;
}

export default KeyboardPreferencesEditor;
