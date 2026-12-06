import { VOICE_MODEL } from '@merkur/whisper-wasm/model';
import {
  type Accessor,
  action,
  type Component,
  createEffect,
  createOptimistic,
  createSignal,
  Loading,
  onSettled,
  refresh,
  Show,
} from 'solid-js';
import Sheet from '../components/Sheet';
import { ariaBool } from '../lib/aria';
import { createOwnedAnimationFrame } from '../lib/owned-scheduled-callback';
import type { VoiceFailure } from '../voice/voice-controller';
import type { Dictation, DictationView } from '../voice/voice-dictation';
import {
  installVoiceModel,
  type ModelInstallResult,
  removeVoiceModel,
  voiceModelInstalled,
} from '../voice/voice-model-client';

/** Level history the meter keeps, one bar per frame while listening. */
const METER_BARS = 48;
const METER_GAP_PX = 2;

const PANEL_BUTTON =
  'focusable-inset flex h-11 min-w-0 flex-1 items-center justify-center rounded-sm border border-solid text-[14px] font-medium select-none active:scale-[0.97] transition-transform duration-tint motion-reduce:transition-none aria-disabled:opacity-50';

/**
 * Hands-free dictation's controls, over the keyboard while a tapped dictation
 * runs: Cancel, the level meter, Insert, and Insert ↵, the one way speech is
 * followed by a Return. Mounted with the keyboard and shown by attribute; the
 * meter is an OffscreenCanvas drawn on the main thread, so nothing here changes
 * text or elements while the terminal draws (docs/performance.md).
 */
export const VoiceHandsFreePanel: Component<{
  readonly dictation: Dictation;
  readonly view: Accessor<DictationView>;
}> = (props) => {
  let canvasEl!: HTMLCanvasElement;
  const shown = (): boolean => props.view().handsFree;
  const transcribing = (): boolean => props.view().phase === 'transcribing';
  const command = (): boolean => props.dictation.controller.mode() === 'command';

  const [mounted, setMounted] = createSignal(false);
  const frame = createOwnedAnimationFrame(
    (callback) => requestAnimationFrame(callback),
    (handle) => cancelAnimationFrame(handle),
  );
  onSettled(() => {
    setMounted(true);
    return () => frame.cancel();
  });

  /** The meter's surface, taken from the canvas the first time it shows. */
  let meter: { surface: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D } | null = null;
  const levels = new Float32Array(METER_BARS);
  let head = 0;
  let cssWidth = 0;
  let cssHeight = 0;
  let color = '';

  createEffect(
    () => mounted() && shown(),
    (visible) => {
      if (!visible) {
        frame.cancel();
        return;
      }
      if (meter === null) {
        const surface = canvasEl.transferControlToOffscreen();
        const ctx = surface.getContext('2d');
        if (ctx === null) return;
        meter = { surface, ctx };
      }
      const { surface, ctx } = meter;
      levels.fill(0);
      size(surface, ctx);
      frame.arm(() => paint(ctx));
    },
  );

  function size(surface: OffscreenCanvas, ctx: OffscreenCanvasRenderingContext2D): void {
    // Read once per showing: the panel only appears over a keyboard whose
    // size is already settled, and a read per frame would force layout.
    const ratio = window.devicePixelRatio || 1;
    cssWidth = canvasEl.clientWidth;
    cssHeight = canvasEl.clientHeight;
    surface.width = Math.max(1, Math.round(cssWidth * ratio));
    surface.height = Math.max(1, Math.round(cssHeight * ratio));
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    color = getComputedStyle(canvasEl).color;
  }

  function paint(ctx: OffscreenCanvasRenderingContext2D): void {
    levels[head] = props.dictation.controller.level();
    head = (head + 1) % METER_BARS;
    ctx.clearRect(0, 0, cssWidth, cssHeight);
    ctx.fillStyle = color;
    const pitch = cssWidth / METER_BARS;
    const width = Math.max(1, pitch - METER_GAP_PX);
    const middle = cssHeight / 2;
    for (let bar = 0; bar < METER_BARS; bar += 1) {
      const level = levels[(head + bar) % METER_BARS] ?? 0;
      // Perceived loudness is logarithmic: -48 dBFS to full scale fills it.
      const db = level > 0 ? 20 * Math.log10(level) : -96;
      const fraction = Math.min(1, Math.max(0.04, (db + 48) / 48));
      const height = fraction * cssHeight;
      ctx.fillRect(bar * pitch, middle - height / 2, width, height);
    }
    if (shown()) frame.arm(() => paint(ctx));
  }

  return (
    // `hidden` on an element with no display class of its own, so the UA rule
    // that hides it is not overridden by a utility.
    <fieldset
      hidden={!shown()}
      aria-label="Dictation"
      data-voice-panel
      class="absolute inset-0 z-1 m-0 min-w-0 border-0 p-0"
    >
      <div class="flex h-full flex-col gap-2 bg-sunken px-3 pt-3 pb-[max(12px,env(safe-area-inset-bottom))]">
        <div class="flex h-5 items-center justify-between text-[12px] text-meta">
          {/* Both labels stay mounted and one is shown: an attribute flip, not a
            text change, while the terminal draws. */}
          <span hidden={!command()}>Command · inserted as a paste</span>
          <span hidden={command()}>Text · typed where the cursor is</span>
          <span hidden={!transcribing()}>Transcribing…</span>
        </div>
        <canvas ref={canvasEl} class="min-h-0 w-full flex-1 text-accentink" />
        <div class="flex gap-2">
          <button
            type="button"
            class={`${PANEL_BUTTON} border-line2 bg-raised text-ink`}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => props.dictation.cancel()}
          >
            Cancel
          </button>
          <button
            type="button"
            aria-disabled={ariaBool(transcribing())}
            aria-busy={ariaBool(transcribing())}
            class={`${PANEL_BUTTON} border-accentline bg-accent text-white`}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => {
              if (!transcribing()) props.dictation.insert(false);
            }}
          >
            Insert
          </button>
          <button
            type="button"
            aria-label="Insert and press Return"
            aria-disabled={ariaBool(transcribing())}
            aria-busy={ariaBool(transcribing())}
            class={`${PANEL_BUTTON} border-line2 bg-raised text-ink`}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => {
              if (!transcribing()) props.dictation.insert(true);
            }}
          >
            Insert ↵
          </button>
        </div>
      </div>
    </fieldset>
  );
};

const FAILURE_TEXT: Record<VoiceFailure, string> = {
  permission:
    'Merkur needs the microphone to hear you. Allow it in your browser’s site settings, then try again.',
  device: 'No microphone could be opened. Check that one is connected and not in use.',
  model:
    'The voice model could not be loaded. Removing it in Keyboard settings and downloading it again repairs it.',
  decode: 'Speech recognition stopped unexpectedly. Press the microphone key to start it again.',
};

const INSTALL_FAILURE_TEXT: Record<Extract<ModelInstallResult, { ok: false }>['reason'], string> = {
  network: 'The download was interrupted. Check the connection and try again.',
  integrity: 'The downloaded model did not match its checksum and was discarded.',
  storage: 'There is not enough storage on this device for the voice model.',
};

const MODEL_MEGABYTES = Math.round(VOICE_MODEL.bytes / 1_000_000);

type InstallState =
  | { readonly kind: 'offer' }
  | { readonly kind: 'downloading'; readonly fraction: number }
  | {
      readonly kind: 'failed';
      readonly reason: Extract<ModelInstallResult, { ok: false }>['reason'];
    };

/**
 * The first press on a device with no model offers it, and a failure that
 * needs the user's hand explains itself. Recognition runs on this device: the
 * model is the only thing ever downloaded, and audio never leaves.
 */
export const VoiceModelSheet: Component<{
  readonly dictation: Dictation;
  readonly view: Accessor<DictationView>;
}> = (props) => {
  const [install, setInstall] = createSignal<InstallState>({ kind: 'offer' });
  const open = (): boolean => props.view().offerModel || props.view().failure !== null;
  const failure = (): VoiceFailure | null => props.view().failure;
  const downloading = (): boolean => install().kind === 'downloading';

  function dismiss(): void {
    // A download carries on behind a dismissed sheet; it finishes or fails
    // on its own, and the key works the moment it has finished.
    props.dictation.dismissOffer();
    props.dictation.dismissFailure();
  }

  function startInstall(): void {
    if (downloading()) return;
    setInstall({ kind: 'downloading', fraction: 0 });
    void installVoiceModel((received, total) => {
      setInstall({ kind: 'downloading', fraction: total > 0 ? received / total : 0 });
    }).then((result) => {
      if (!result.ok) {
        setInstall({ kind: 'failed', reason: result.reason });
        return;
      }
      setInstall({ kind: 'offer' });
      props.dictation.dismissOffer();
      props.dictation.controller.refreshModel();
    });
  }

  return (
    <Sheet open={open()} title="Voice input" onDismiss={dismiss}>
      <Show
        when={failure()}
        fallback={
          <div class="flex flex-col gap-3 text-[13px] leading-relaxed">
            <p>
              Speak instead of typing. Recognition runs entirely on this device: your voice and what
              you say never leave it.
            </p>
            <p class="text-meta">
              It needs a one-time {MODEL_MEGABYTES} MB download of the speech model, kept on this
              device until you remove it in Keyboard settings.
            </p>
            <Show when={install().kind === 'failed'}>
              <p role="alert" class="text-badink">
                {(() => {
                  const state = install();
                  return state.kind === 'failed' ? INSTALL_FAILURE_TEXT[state.reason] : '';
                })()}
              </p>
            </Show>
            <button
              type="button"
              class="btn-primary h-11"
              aria-disabled={ariaBool(downloading())}
              aria-busy={ariaBool(downloading())}
              onClick={startInstall}
            >
              {(() => {
                const state = install();
                return state.kind === 'downloading'
                  ? `Downloading… ${Math.round(state.fraction * 100)}%`
                  : `Download ${MODEL_MEGABYTES} MB`;
              })()}
            </button>
          </div>
        }
      >
        {(reason) => <p class="text-[13px] leading-relaxed">{FAILURE_TEXT[reason()]}</p>}
      </Show>
    </Sheet>
  );
};

const VOICE_MODEL_STATE_ID = 'voice-model-state';

/**
 * Keyboard settings' voice model row: whether the model is on this device, and
 * the one way to take it off. Device state, outside the account's keyboard
 * settings; the terminal's keyboard rechecks it each time it is shown.
 */
export const VoiceModelRow: Component = () => {
  const [installed, setInstalled] = createOptimistic(() => voiceModelInstalled());
  const remove = action(function* () {
    setInstalled(false);
    yield removeVoiceModel();
    refresh(installed);
  });

  return (
    <div class="pref-row">
      <span class="min-w-0 flex-1">
        <span class="pref-name">Voice model</span>
        <span id={VOICE_MODEL_STATE_ID} class="pref-sub">
          <Loading fallback="Checking this device…">
            {installed()
              ? `${MODEL_MEGABYTES} MB · on this device`
              : 'Not downloaded · the microphone key offers it'}
          </Loading>
        </span>
      </span>
      {/* Stays in place once removed, so focus never drops from under the
          press: with nothing to remove it says why and takes no press. */}
      <Loading fallback={null}>
        <button
          type="button"
          aria-disabled={ariaBool(!installed())}
          aria-describedby={installed() ? undefined : VOICE_MODEL_STATE_ID}
          class="focusable shrink-0 min-h-[44px] cursor-pointer rounded-sm border-none bg-transparent px-[10px] text-[13px] font-medium text-badink active:bg-lifted aria-disabled:(cursor-default text-meta active:bg-transparent)"
          onClick={() => {
            if (installed()) void remove();
          }}
        >
          Remove
        </button>
      </Loading>
    </div>
  );
};
