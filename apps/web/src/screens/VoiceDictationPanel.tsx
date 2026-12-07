import { COLORS, UI_STACK } from '@merkur/quicksilver/tokens';
import { VOICE_MODELS_BYTES } from '@merkur/whisper-wasm/model';
import { animate } from 'motion';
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
import MessageSlot from '../components/MessageSlot';
import Sheet from '../components/Sheet';
import { ariaBool } from '../lib/aria';
import { fadeTransition, hintMotion, NAV_SPRING, springTransition } from '../lib/motion';
import { createOwnedAnimationFrame } from '../lib/owned-scheduled-callback';
import { type Answer, createSubmission, DONE, refused } from '../lib/submission';
import { layoutTranscript } from '../voice/transcript-layout';
import type { VoiceFailure } from '../voice/voice-controller';
import type { Dictation, DictationView } from '../voice/voice-dictation';
import {
  installVoiceModel,
  removeVoiceModel,
  voiceModelInstalled,
} from '../voice/voice-model-client';
import type { ModelFailure } from '../voice/voice-model-protocol';

/**
 * The meter moves at a fixed rate in time, not a bar per frame, so it runs at
 * one speed on a 60 Hz and a 120 Hz screen, and it slides between bars by
 * sub-pixel amounts, so it glides instead of stepping.
 */
const METER_SAMPLE_MS = 50;
/** Bars across the meter: 1.8 s of speech at the rate above. */
const METER_BARS = 36;
/** A bar's width as a share of its pitch; the rest is the gap. */
const METER_BAR_SHARE = 0.5;
/** The tallest bar in CSS px: a waveform, not a wall. */
const METER_MAX_PX = 64;
/**
 * dBFS drawn as the smallest and the tallest bar. The microphone is
 * unprocessed (no automatic gain), so speech at arm's length peaks around
 * -30 to -12 dBFS and a quiet room near -55: the ceiling is where speaking up
 * fills the meter, the floor just above the room.
 */
const METER_FLOOR_DB = -54;
const METER_CEILING_DB = -12;
/**
 * The scale's curve over that range: above 1 it keeps speech peaks, which sit
 * within 20 dB of each other, from drawing as a wall of near-equal bars.
 */
const METER_CURVE = 1.5;
/** Bars over which the older edge fades out, and the newer edge fades in. */
const METER_FADE_OUT_BARS = 6;
const METER_FADE_IN_BARS = 1.5;

const PANEL_BUTTON =
  'focusable-inset flex h-11 min-w-0 flex-1 items-center justify-center rounded-sm border border-solid text-[14px] font-medium select-none active:scale-[0.97] transition-transform duration-tint motion-reduce:transition-none aria-disabled:opacity-50';

/** How far the panel rises as it arrives over the keyboard, in CSS px. */
const PANEL_RISE_PX = 8;

const TRANSCRIPT_FONT = `400 16px ${UI_STACK}`;
const TRANSCRIPT_LINE_PX = 22;
const TRANSCRIPT_PAD_PX = 12;
/** What the transcript shows before the first words. */
const TRANSCRIPT_WAITING = 'Listening…';

/**
 * A frame loop owned by the component, and whether it has mounted. At unmount
 * the frame is cancelled, then `cleanup` runs.
 */
function createCanvasFrame(cleanup: () => void) {
  const [mounted, setMounted] = createSignal(false);
  const frame = createOwnedAnimationFrame(
    (callback) => requestAnimationFrame(callback),
    (handle) => cancelAnimationFrame(handle),
  );
  onSettled(() => {
    setMounted(true);
    return () => {
      frame.cancel();
      cleanup();
    };
  });
  return { mounted, frame };
}

/**
 * Size `surface` to its canvas's laid-out box at the device's pixel ratio, and
 * return the box in CSS pixels. Read once per showing: a read per frame would
 * force layout.
 */
function fitSurface(
  canvas: HTMLCanvasElement,
  surface: OffscreenCanvas,
  ctx: OffscreenCanvasRenderingContext2D,
): { readonly width: number; readonly height: number } {
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  surface.width = Math.max(1, Math.round(width * ratio));
  surface.height = Math.max(1, Math.round(height * ratio));
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  return { width, height };
}

/**
 * The live transcript of the utterance: settled words in ink, the words still
 * free to change in `meta`. Drawn on an OffscreenCanvas on the main thread, a
 * frame per change at most, so nothing over the terminal changes text while it
 * draws (docs/performance.md); the inserted text is what a screen reader
 * hears.
 *
 * `top` fills the canvas from its top edge and grows down (the hands-free
 * panel); `bottom` is a card on the canvas's bottom edge that grows up (the
 * strip over the keyboard while a hold lasts). Either keeps the newest lines
 * when the text outgrows it.
 */
const VoiceTranscript: Component<{
  readonly dictation: Dictation;
  readonly shown: Accessor<boolean>;
  readonly anchor: 'top' | 'bottom';
  readonly class: string;
}> = (props) => {
  let canvasEl!: HTMLCanvasElement;
  let target: { surface: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D } | null = null;
  let unobserve: (() => void) | null = null;
  /** The canvas is measured on the first frame after it shows, once its layout has settled. */
  let measured = false;
  let cssWidth = 0;
  let cssHeight = 0;
  const { mounted, frame } = createCanvasFrame(() => unobserve?.());

  function schedule(): void {
    if (!frame.isArmed()) frame.arm(paint);
  }

  createEffect(
    () => mounted() && props.shown(),
    (visible) => {
      unobserve?.();
      unobserve = null;
      if (!visible) {
        frame.cancel();
        return;
      }
      if (target === null) {
        const surface = canvasEl.transferControlToOffscreen();
        const ctx = surface.getContext('2d');
        if (ctx === null) return;
        target = { surface, ctx };
        // A canvas never asks for a font to load; draw again once it has.
        void document.fonts.load(TRANSCRIPT_FONT).then(schedule, schedule);
      }
      measured = false;
      unobserve = props.dictation.observeTranscript(schedule);
      schedule();
    },
  );

  function paint(): void {
    if (target === null) return;
    const { surface, ctx } = target;
    if (!measured) {
      ({ width: cssWidth, height: cssHeight } = fitSurface(canvasEl, surface, ctx));
      measured = true;
    }
    ctx.clearRect(0, 0, cssWidth, cssHeight);
    ctx.font = TRANSCRIPT_FONT;
    ctx.textBaseline = 'middle';
    const transcript = props.dictation.transcript();
    const settled = transcript?.settled ?? '';
    const tentative = transcript?.tentative ?? '';
    const waiting = settled.length === 0 && tentative.length === 0;
    const lines = layoutTranscript(
      settled,
      waiting ? TRANSCRIPT_WAITING : tentative,
      cssWidth - 2 * TRANSCRIPT_PAD_PX,
      (text) => ctx.measureText(text).width,
    );
    const rows = Math.max(1, Math.floor((cssHeight - 2 * TRANSCRIPT_PAD_PX) / TRANSCRIPT_LINE_PX));
    const visible = lines.slice(-rows);
    let top = 0;
    if (props.anchor === 'bottom') {
      const card = visible.length * TRANSCRIPT_LINE_PX + 2 * TRANSCRIPT_PAD_PX;
      top = cssHeight - card;
      ctx.beginPath();
      ctx.roundRect(0, top, cssWidth, card + TRANSCRIPT_PAD_PX, TRANSCRIPT_PAD_PX);
      ctx.fillStyle = COLORS.panel;
      ctx.fill();
      ctx.strokeStyle = COLORS.line2;
      ctx.stroke();
    }
    for (const [index, line] of visible.entries()) {
      const y = top + TRANSCRIPT_PAD_PX + (index + 0.5) * TRANSCRIPT_LINE_PX;
      for (const run of line) {
        ctx.fillStyle = run.tentative ? COLORS.meta : COLORS.ink;
        ctx.fillText(run.text, TRANSCRIPT_PAD_PX + run.x, y);
      }
    }
  }

  return <canvas ref={canvasEl} class={props.class} />;
};

/**
 * The transcript while a hold lasts, and after the lift until the rest is
 * inserted: a card on the keyboard's top edge, over the quick-access row and
 * the terminal, taking no pointer. Shown by attribute.
 */
export const VoiceHoldTranscript: Component<{
  readonly dictation: Dictation;
  readonly view: Accessor<DictationView>;
}> = (props) => {
  const shown = (): boolean => {
    const { phase, handsFree } = props.view();
    if (handsFree) return false;
    return phase === 'opening' || phase === 'listening' || phase === 'transcribing';
  };
  return (
    <div
      hidden={!shown()}
      data-voice-hold-transcript
      class="pointer-events-none absolute inset-x-0 bottom-full z-1 h-[112px]"
    >
      <VoiceTranscript
        dictation={props.dictation}
        shown={shown}
        anchor="bottom"
        class="block h-full w-full"
      />
    </div>
  );
};

/**
 * Hands-free dictation, over the keyboard while a tapped dictation runs: the
 * live transcript, the level meter, Cancel and Insert. Mounted with the
 * keyboard and shown by attribute; the transcript and the meter are
 * OffscreenCanvases drawn on the main thread, so nothing here changes text or
 * elements while the terminal draws (docs/performance.md). It rises in on a
 * spring and fades out, opacity and transform only; while it leaves it is
 * inert, so the keys under it take the next press at once.
 *
 * Insert puts the fixed text in at once and the panel stays up, Cancel and
 * Insert busy, until the rest has been decoded and inserted: a Return pressed
 * after the panel leaves always follows the whole dictation.
 */
export const VoiceHandsFreePanel: Component<{
  readonly dictation: Dictation;
  readonly view: Accessor<DictationView>;
}> = (props) => {
  let panelEl!: HTMLFieldSetElement;
  let canvasEl!: HTMLCanvasElement;
  let panelMotion: ReturnType<typeof animate> | null = null;
  const shown = (): boolean => props.view().handsFree;
  const transcribing = (): boolean => props.view().phase === 'transcribing';

  const { mounted, frame } = createCanvasFrame(() => panelMotion?.stop());

  /** The meter's surface, taken from the canvas the first time it shows. */
  let meter: { surface: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D } | null = null;
  /** Committed bars, a ring; the newest is at `head - 1`. */
  const bars = new Float32Array(METER_BARS);
  let head = 0;
  /** The loudest level since the newest bar: the bar still listening. */
  let pending = 0;
  /** Frame time of the newest bar; -1 before the first frame. */
  let sampledAt = -1;
  let cssWidth = 0;
  let cssHeight = 0;

  createEffect(
    () => mounted() && shown(),
    (visible) => {
      if (!visible) {
        frame.cancel();
        if (!panelEl.hidden) leave();
        return;
      }
      enter();
      if (meter === null) {
        const surface = canvasEl.transferControlToOffscreen();
        const ctx = surface.getContext('2d');
        if (ctx === null) return;
        meter = { surface, ctx };
      }
      const { surface, ctx } = meter;
      bars.fill(0);
      head = 0;
      pending = 0;
      sampledAt = -1;
      size(surface, ctx);
      frame.arm((now) => paint(ctx, now));
    },
  );

  function enter(): void {
    panelMotion?.stop();
    panelEl.inert = false;
    panelEl.hidden = false;
    // The rise is a spring, so a panel turned back mid-exit carries on from
    // where it is; opacity is a short fade that lands before the rise does.
    const arrival = animate(
      panelEl,
      { opacity: [0, 1], y: [PANEL_RISE_PX, 0] },
      { ...springTransition(NAV_SPRING), opacity: fadeTransition(0.12) },
    );
    panelMotion = arrival;
    hintMotion([panelEl], arrival);
  }

  function leave(): void {
    panelMotion?.stop();
    panelEl.inert = true;
    const exit = animate(panelEl, { opacity: 0, y: PANEL_RISE_PX / 2 }, fadeTransition(0.1));
    panelMotion = exit;
    hintMotion([panelEl], exit);
    const done = (): void => {
      if (panelMotion !== exit) return;
      panelEl.hidden = true;
      panelEl.inert = false;
    };
    exit.finished.then(done, done);
  }

  function size(surface: OffscreenCanvas, ctx: OffscreenCanvasRenderingContext2D): void {
    // The panel only appears over a keyboard whose size is already settled.
    ({ width: cssWidth, height: cssHeight } = fitSurface(canvasEl, surface, ctx));
    ctx.fillStyle = getComputedStyle(canvasEl).color;
  }

  function paint(ctx: OffscreenCanvasRenderingContext2D, now: number): void {
    if (sampledAt < 0) sampledAt = now;
    // The controller hands over the loudest quantum since the last frame, so
    // the bar still listening grows into its level over its 50 ms.
    pending = Math.max(pending, props.dictation.controller.level());
    // A stalled page catches up by at most a meter's width.
    sampledAt = Math.max(sampledAt, now - METER_SAMPLE_MS * METER_BARS);
    while (now - sampledAt >= METER_SAMPLE_MS) {
      bars[head] = pending;
      head = (head + 1) % METER_BARS;
      pending = 0;
      sampledAt += METER_SAMPLE_MS;
    }

    ctx.clearRect(0, 0, cssWidth, cssHeight);
    const pitch = cssWidth / METER_BARS;
    const slide = ((now - sampledAt) / METER_SAMPLE_MS) * pitch;
    const right = cssWidth - pitch / 2;
    // The bar still listening enters at the right edge and becomes the newest.
    drawBar(ctx, right + pitch - slide, pending, pitch);
    for (let age = 0; age < METER_BARS; age += 1) {
      const level = bars[(head - 1 - age + METER_BARS) % METER_BARS] ?? 0;
      drawBar(ctx, right - age * pitch - slide, level, pitch);
    }
    ctx.globalAlpha = 1;
    if (shown()) frame.arm((next) => paint(ctx, next));
  }

  function drawBar(
    ctx: OffscreenCanvasRenderingContext2D,
    center: number,
    level: number,
    pitch: number,
  ): void {
    const fade = Math.min(
      center / (METER_FADE_OUT_BARS * pitch),
      (cssWidth - center) / (METER_FADE_IN_BARS * pitch),
      1,
    );
    if (fade <= 0) return;
    // Loudness is heard logarithmically, so the scale is decibels; silence is
    // a dot, as wide as a bar.
    const db = level > 0 ? 20 * Math.log10(level) : METER_FLOOR_DB;
    const linear = Math.min(
      1,
      Math.max(0, (db - METER_FLOOR_DB) / (METER_CEILING_DB - METER_FLOOR_DB)),
    );
    const fraction = linear ** METER_CURVE;
    const width = pitch * METER_BAR_SHARE;
    const tallest = Math.min(cssHeight, METER_MAX_PX);
    const height = width + fraction * (tallest - width);
    ctx.globalAlpha = fade;
    ctx.beginPath();
    ctx.roundRect(center - width / 2, (cssHeight - height) / 2, width, height, width / 2);
    ctx.fill();
  }

  return (
    // `hidden` on an element with no display class of its own, so the UA rule
    // that hides it is not overridden by a utility. Enter and leave set it, so
    // the panel stays on screen while it fades out.
    <fieldset
      ref={panelEl}
      hidden
      aria-label="Dictation"
      data-voice-panel
      class="absolute inset-0 z-1 m-0 min-w-0 border-0 p-0"
    >
      <div class="flex h-full flex-col gap-2 bg-sunken px-3 pb-[max(12px,env(safe-area-inset-bottom))]">
        {/* Full bleed: the transcript's own padding lines its text up with the buttons. */}
        <VoiceTranscript
          dictation={props.dictation}
          shown={shown}
          anchor="top"
          class="-mx-3 block min-h-0 flex-1"
        />
        <canvas ref={canvasEl} class="mb-2 h-12 w-full shrink-0 text-accentink" />
        <div class="flex gap-2">
          <button
            type="button"
            aria-disabled={ariaBool(transcribing())}
            aria-busy={ariaBool(transcribing())}
            class={`${PANEL_BUTTON} border-line2 bg-raised text-ink`}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => {
              // The fixed text is already in: the rest follows it.
              if (!transcribing()) props.dictation.cancel();
            }}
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
              if (!transcribing()) props.dictation.insert();
            }}
          >
            Insert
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
  lost: 'The microphone stopped while you were speaking, so nothing was inserted. Check it, then press the microphone key again.',
  model:
    'The voice model could not be loaded. Removing it in Keyboard settings and downloading it again repairs it.',
  decode: 'Speech recognition stopped unexpectedly. Press the microphone key to start it again.',
};

const INSTALL_FAILURE_TEXT: Record<ModelFailure, string> = {
  network: 'The download was interrupted. Check the connection and try again.',
  integrity: 'The downloaded model did not match its checksum and was discarded.',
  storage: 'There is not enough storage on this device for the voice model.',
};
const INSTALL_FAILURES = Object.values(INSTALL_FAILURE_TEXT);

const MODEL_MEGABYTES = Math.round(VOICE_MODELS_BYTES / 1_000_000);

/**
 * The first press on a device with no model offers it, and a failure that
 * needs the user's hand explains itself. Recognition runs on this device: the
 * model is the only thing ever downloaded, and audio never leaves.
 */
export const VoiceModelSheet: Component<{
  readonly dictation: Dictation;
  readonly view: Accessor<DictationView>;
}> = (props) => {
  /** The running download's share received, for its progress bar. */
  const [fraction, setFraction] = createSignal(0);
  const download = createSubmission(async (): Promise<Answer<ModelFailure>> => {
    const result = await installVoiceModel((received, total) => {
      setFraction(total > 0 ? received / total : 0);
    });
    return result.ok ? DONE : refused(result.reason);
  });
  const open = (): boolean => props.view().offerModel || props.view().failure !== null;
  const failure = (): VoiceFailure | null => props.view().failure;
  const downloading = download.pending;

  function dismiss(): void {
    // A download carries on behind a dismissed sheet; it finishes or fails
    // on its own, and the key works the moment it has finished.
    props.dictation.dismissOffer();
    props.dictation.dismissFailure();
  }

  async function startInstall(): Promise<void> {
    if (downloading()) return;
    const answer = await download.submit();
    // The next attempt's bar starts empty.
    setFraction(0);
    if (answer.kind !== 'done') return;
    props.dictation.dismissOffer();
    props.dictation.controller.refreshModel();
  }

  return (
    <Sheet open={open()} title="Voice input" onDismiss={dismiss} withoutDone>
      <Show
        when={failure()}
        fallback={
          <div class="flex flex-col gap-3 text-[13px] leading-relaxed">
            {/* A download's failure takes the description's place, announced
              by the slot's live region, which was mounted with the sheet. */}
            <MessageSlot
              error={(() => {
                const reason = download.failure();
                return reason === null ? '' : INSTALL_FAILURE_TEXT[reason];
              })()}
              reserve={INSTALL_FAILURES}
              attempt={download.attempt()}
            >
              Dictate instead of typing. It runs on this device; your voice never leaves it.
            </MessageSlot>
            {/* While the model downloads the button is its progress bar: the
              track covers the button's own fill, and the bar is a transform,
              so it glides from one reported step to the next without layout. */}
            <button
              type="button"
              class="btn-primary h-11 overflow-hidden"
              aria-disabled={ariaBool(downloading())}
              aria-busy={ariaBool(downloading())}
              onClick={() => void startInstall()}
            >
              <span aria-hidden="true" hidden={!downloading()} class="absolute inset-0 bg-raised" />
              <span
                aria-hidden="true"
                hidden={!downloading()}
                class="absolute inset-0 origin-left bg-accent transition-transform duration-200 ease-linear motion-reduce:transition-none"
                style={{ transform: `scaleX(${fraction()})` }}
              />
              <span class="relative tabular-nums">
                {downloading()
                  ? `${Math.round(fraction() * MODEL_MEGABYTES)} of ${MODEL_MEGABYTES} MB`
                  : `Download ${MODEL_MEGABYTES} MB`}
              </span>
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
const REMOVE_FAILURE_TEXT = 'The voice model could not be removed from this device’s storage.';

/**
 * Keyboard settings' voice model row: whether the model is on this device, and
 * the one way to take it off. Device state, outside the account's keyboard
 * settings; the terminal's keyboard rechecks it each time it is shown.
 */
export const VoiceModelRow: Component = () => {
  const [installed, setInstalled] = createOptimistic(() => voiceModelInstalled());
  const removal = createSubmission(
    async (): Promise<Answer<'storage'>> =>
      (await removeVoiceModel()) ? DONE : refused('storage'),
  );
  const remove = action(function* () {
    setInstalled(false);
    yield removal.submit();
    // What is on the device now, whether or not the removal went through.
    refresh(installed);
  });

  return (
    <div class="pref-row">
      <div class="min-w-0 flex-1">
        <span class="pref-name">Voice model</span>
        <MessageSlot
          id={VOICE_MODEL_STATE_ID}
          class="pref-sub"
          error={removal.failure() === null ? '' : REMOVE_FAILURE_TEXT}
          reserve={[REMOVE_FAILURE_TEXT]}
          attempt={removal.attempt()}
        >
          <Loading fallback="Checking this device…">
            {installed()
              ? `${MODEL_MEGABYTES} MB · on this device`
              : 'Not downloaded · the microphone key offers it'}
          </Loading>
        </MessageSlot>
      </div>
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
