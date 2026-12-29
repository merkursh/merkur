import { OUT_EASE } from '@merkur/quicksilver/motion';
import { COLORS, UI_STACK } from '@merkur/quicksilver/tokens';
import {
  VOICE_NOTICE_PATH,
  VOICE_TIERS,
  type VoiceTier,
  voiceModelSetBytes,
} from '@merkur/whisper-wasm/model';
import { animate } from 'motion';
import {
  type Accessor,
  action,
  type Component,
  createEffect,
  createOptimistic,
  createSignal,
  For,
  flush,
  Loading,
  onSettled,
  refresh,
  Show,
} from 'solid-js';
import ChoiceTile from '../components/ChoiceTile';
import MessageSlot from '../components/MessageSlot';
import Sheet from '../components/Sheet';
import { ariaBool } from '../lib/aria';
import { fadeTransition, hintMotion, motionDuration } from '../lib/motion';
import { createOwnedAnimationFrame } from '../lib/owned-scheduled-callback';
import { rovingFocus } from '../lib/roving-focus';
import { ABANDONED, type Answer, createSubmission, DONE, refused } from '../lib/submission';
import { layoutTranscript } from '../voice/transcript-layout';
import { recommendedVoiceTier } from '../voice/voice-browser';
import type { VoiceFailure } from '../voice/voice-controller';
import type { Dictation, DictationView } from '../voice/voice-dictation';
import {
  installingVoiceTier,
  installVoiceModel,
  removeVoiceModel,
  stopVoiceModelInstall,
  voiceModelStatus,
} from '../voice/voice-model-client';
import type { ModelFailure, VoiceModelStatus } from '../voice/voice-model-protocol';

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

/** How far the panel rises as it arrives over the keyboard, in CSS px, and for how long. */
const PANEL_RISE_PX = 8;
const PANEL_RISE_SECONDS = 0.22;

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
 * Take `canvas` over as an OffscreenCanvas. Done as the component mounts, so the
 * task that shows a panel does nothing but start its arrival; null only if the
 * engine refuses a 2D context, and the canvas is then left blank.
 */
function takeSurface(
  canvas: HTMLCanvasElement,
): { surface: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D } | null {
  const surface = canvas.transferControlToOffscreen();
  const ctx = surface.getContext('2d');
  return ctx === null ? null : { surface, ctx };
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
) {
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
 * panel); `center` centres its lines in the canvas (the quick-access row's
 * place while a hold lasts). Either keeps the newest lines when the text
 * outgrows it.
 */
const VoiceTranscript: Component<{
  readonly dictation: Dictation;
  readonly shown: Accessor<boolean>;
  readonly anchor: 'top' | 'center';
  readonly class: string;
}> = (props) => {
  let canvasEl!: HTMLCanvasElement;
  /** Taken at mount; undefined until then. */
  let target: ReturnType<typeof takeSurface> | undefined;
  let unobserve: (() => void) | null = null;
  /** The canvas is measured on the first frame after it shows, once its layout has settled. */
  let measured = false;
  let cssWidth = 0;
  let cssHeight = 0;
  const { mounted, frame } = createCanvasFrame(() => unobserve?.());

  function schedule(): void {
    if (!frame.isArmed()) frame.arm(paint);
  }

  /** A canvas never asks for a font to load; a shown transcript draws again once it has. */
  function fontLoaded(): void {
    if (props.shown()) schedule();
  }

  createEffect(
    () => (mounted() ? props.shown() : null),
    (visible) => {
      if (visible === null) return;
      if (target === undefined) {
        target = takeSurface(canvasEl);
        if (target !== null) void document.fonts.load(TRANSCRIPT_FONT).then(fontLoaded, fontLoaded);
      }
      unobserve?.();
      unobserve = null;
      if (!visible) {
        frame.cancel();
        return;
      }
      measured = false;
      unobserve = props.dictation.observeTranscript(schedule);
      schedule();
    },
  );

  function paint(): void {
    if (!target) return;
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
    const top =
      props.anchor === 'center'
        ? (cssHeight - visible.length * TRANSCRIPT_LINE_PX) / 2
        : TRANSCRIPT_PAD_PX;
    for (const [index, line] of visible.entries()) {
      const y = top + (index + 0.5) * TRANSCRIPT_LINE_PX;
      for (const run of line) {
        ctx.fillStyle = run.tentative ? COLORS.meta : COLORS.ink;
        ctx.fillText(run.text, TRANSCRIPT_PAD_PX + run.x, y);
      }
    }
  }

  return <canvas ref={canvasEl} class={props.class} />;
};

/** Whether a hold's transcript has the quick-access row's place. */
export function holdTranscriptShown(view: DictationView): boolean {
  if (view.handsFree) return false;
  return view.phase === 'opening' || view.phase === 'listening' || view.phase === 'transcribing';
}

/**
 * The transcript while a hold lasts, and after the lift until the rest is
 * inserted: it takes the quick-access row's place, the row's own box, so
 * nothing over the terminal moves or covers it. Its newest line shows. Shown
 * by attribute; the row under it is inert meanwhile.
 */
export const VoiceHoldTranscript: Component<{
  readonly dictation: Dictation;
  readonly view: Accessor<DictationView>;
}> = (props) => {
  const shown = (): boolean => holdTranscriptShown(props.view());
  return (
    <div
      hidden={!shown()}
      data-voice-hold-transcript
      class="absolute inset-0 z-1 border-t border-solid border-line1 bg-sunken"
    >
      <VoiceTranscript
        dictation={props.dictation}
        shown={shown}
        anchor="center"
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
 * elements while the terminal draws (docs/performance.md). It rises and fades
 * in and fades out, opacity and transform only, on the compositor in every
 * engine; while it leaves it is inert, so the keys under it take the next
 * press at once.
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

  /** The meter's surface, taken at mount; undefined until then. */
  let meter: ReturnType<typeof takeSurface> | undefined;
  /** Committed bars, a ring; the newest is at `head - 1`. */
  const bars = new Float32Array(METER_BARS);
  let head = 0;
  /** The loudest level since the newest bar: the bar still listening. */
  let pending = 0;
  /** Frame time of the newest bar; -1 before the first frame. */
  let sampledAt = -1;
  /** The meter is measured on the first frame after the panel shows. */
  let measured = false;
  let cssWidth = 0;
  let cssHeight = 0;

  createEffect(
    () => (mounted() ? shown() : null),
    (visible) => {
      if (visible === null) return;
      if (meter === undefined) meter = takeSurface(canvasEl);
      if (!visible) {
        frame.cancel();
        if (!panelEl.hidden) leave();
        return;
      }
      enter();
      if (meter === null) return;
      const { surface, ctx } = meter;
      bars.fill(0);
      head = 0;
      pending = 0;
      sampledAt = -1;
      measured = false;
      frame.arm((now) => paint(surface, ctx, now));
    },
  );

  function enter(): void {
    panelMotion?.stop();
    panelEl.inert = false;
    // A panel turned back mid-exit carries on from where it is.
    const fresh = panelEl.hidden;
    // The base style is the arrival's first keyframe before the panel shows.
    // WebKit paints a newly shown, newly composited element at its base style
    // until the animation reaches the compositor: left at opacity 1, the
    // panel drew whole for a frame, vanished, then faded in.
    if (fresh) panelEl.style.opacity = '0';
    panelEl.hidden = false;
    // A cubic Bézier, not a spring: Motion hands a spring to WAAPI as a
    // `linear()` easing, and WebKit before threaded time-based animations runs
    // a `linear()` effect on the main thread, and with it every other effect on
    // the element, the fade included. The arrival lands while the microphone
    // opens, the main thread's busiest moment, and stuttered there. Opacity is
    // a short fade that lands before the rise does.
    const arrival = animate(
      panelEl,
      fresh ? { opacity: [0, 1], y: [PANEL_RISE_PX, 0] } : { opacity: 1, y: 0 },
      {
        duration: motionDuration(PANEL_RISE_SECONDS),
        ease: OUT_EASE,
        opacity: fadeTransition(0.12),
      },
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

  function paint(
    surface: OffscreenCanvas,
    ctx: OffscreenCanvasRenderingContext2D,
    now: number,
  ): void {
    if (!measured) {
      // Sizing the surface resets its context, the fill included.
      ({ width: cssWidth, height: cssHeight } = fitSurface(canvasEl, surface, ctx));
      ctx.fillStyle = COLORS.accentink;
      measured = true;
    }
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
    if (shown()) frame.arm((next) => paint(surface, ctx, next));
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
        <canvas ref={canvasEl} class="mb-2 h-12 w-full shrink-0" />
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
  permission: 'Allow the microphone in your browser’s site settings, then try again.',
  device: 'No microphone could be opened. Check that one is connected and not in use.',
  lost: 'The microphone stopped, so nothing was inserted. Check it and try again.',
  model: 'The voice model could not be loaded. Try again, or replace it with a fresh download.',
  decode: 'Speech recognition stopped. Press the microphone key to start again.',
};

const INSTALL_FAILURE_TEXT: Record<ModelFailure, string> = {
  network: 'Download interrupted. Continue when you are online.',
  integrity: 'The download was damaged and discarded. Try again.',
  storage: 'Not enough storage on this device.',
};
const INSTALL_FAILURES = Object.values(INSTALL_FAILURE_TEXT);

const TIER_NAME: Record<VoiceTier, string> = { small: 'Small', medium: 'Medium', large: 'Large' };

/** What a size is chosen for, the three in one breath. */
const TIER_NOTE: Record<VoiceTier, string> = {
  small: 'Smallest',
  medium: 'Balanced',
  large: 'Most responsive',
};

function megabytes(bytes: number): number {
  return Math.round(bytes / 1_000_000);
}

function tierMegabytes(tier: VoiceTier): number {
  return megabytes(voiceModelSetBytes(tier));
}

/** The size this device runs best, once it has been measured; null when it could not be. */
type Recommendation = VoiceTier | 'checking' | null;

function createRecommendation(): Accessor<Recommendation> {
  const [recommendation] = createSignal<Recommendation>(() => recommendedVoiceTier(), {
    loadingValue: 'checking',
  });
  return recommendation;
}

/**
 * Whose models these are, wherever a size is offered: NVIDIA's own attribution line for Large, and
 * every model's licence in full behind the link, in a tab of its own so the download stays.
 */
const ModelNotice: Component = () => (
  <p class="w-full text-[12px] leading-[1.5] text-meta">
    Large: Licensed by NVIDIA Corporation under the NVIDIA Open Model License.{' '}
    <a class="text-body underline" href={VOICE_NOTICE_PATH} target="_blank" rel="noopener">
      Voice model licenses
    </a>
  </p>
);

/** What the sheet draws until the device has answered. */
const ASSUMED_STATUS: VoiceModelStatus = { installed: null, part: null };

/** How much of `tier` an unfinished download left here, in bytes. */
function partOf(status: VoiceModelStatus, tier: VoiceTier): number {
  return status.part?.tier === tier ? status.part.received : 0;
}

/**
 * A tier's download as a submission, with the bytes received for its
 * progress. `install` resolves how the attempt ended; it starts from the bytes
 * an earlier attempt left, and a stop is not a failure to report.
 */
function createModelDownload() {
  const [received, setReceived] = createSignal(0);
  /** The size of the last download, which every `install` sets first. */
  const [tier, setTier] = createSignal<VoiceTier>('small');
  const submission = createSubmission(async (next: VoiceTier): Promise<Answer<ModelFailure>> => {
    const result = await installVoiceModel(next, setReceived);
    if (result.ok) return DONE;
    return result.reason === 'stopped' ? ABANDONED : refused(result.reason);
  });
  function install(next: VoiceTier, held: number): Promise<Answer<ModelFailure>> {
    submission.clear();
    setTier(next);
    setReceived(held);
    // Written now: a write in the frame an action starts is held until it settles.
    flush();
    return submission.submit(next);
  }
  return { received, tier, submission, install };
}

type ModelDownload = ReturnType<typeof createModelDownload>;

/**
 * The size to download, and its download. The one this device runs best is
 * chosen until the user picks. While that is being measured nothing is, so what
 * a press downloads never changes under the finger; a pick does not wait for it.
 * While the model downloads the button is its progress bar and stops it: the
 * track covers the button's own fill, and the bar is a transform, so it glides
 * from one reported step to the next without layout. A download that ended early
 * is continued, and says how much of it is here.
 */
const ModelOffer: Component<{
  readonly download: ModelDownload;
  onInstalled(): void;
}> = (props) => {
  const [status] = createSignal<VoiceModelStatus>(() => voiceModelStatus(), {
    loadingValue: ASSUMED_STATUS,
  });
  const recommendation = createRecommendation();
  const [picked, setPicked] = createSignal<VoiceTier | null>(null);
  const downloading = (): boolean => props.download.submission.pending();
  const tier = (): VoiceTier | null => {
    if (downloading()) return props.download.tier();
    const best = recommendation();
    return picked() ?? status().part?.tier ?? (best === 'checking' ? null : best);
  };
  const received = (): number => {
    if (downloading()) return props.download.received();
    const chosen = tier();
    return chosen === null ? 0 : partOf(status(), chosen);
  };
  /** The share of the chosen set that is here. */
  const share = (): number => {
    const chosen = tier();
    return chosen === null ? 0 : received() / voiceModelSetBytes(chosen);
  };
  const checking = (): boolean => tier() === null && recommendation() === 'checking';

  async function start(next: VoiceTier): Promise<void> {
    const answer = await props.download.install(next, partOf(status(), next));
    if (answer.kind === 'done') props.onInstalled();
    // What a stopped or interrupted download left is what the button continues.
    else refresh(status);
  }

  onSettled(() => {
    // Keyboard settings may have started one: this joins it and shows it.
    const running = installingVoiceTier();
    if (running !== null && !downloading()) void start(running);
  });

  const label = (): string => {
    const chosen = tier();
    if (chosen === null) return checking() ? 'Checking this device…' : 'Choose a size';
    const total = tierMegabytes(chosen);
    if (downloading()) return `Stop · ${megabytes(received())} of ${total} MB`;
    return received() > 0
      ? `Continue · ${megabytes(received())} of ${total} MB`
      : `Download ${total} MB`;
  };

  return (
    <div class="flex flex-col gap-3 text-[13px] leading-relaxed">
      {/* A download's failure takes the description's place, announced by the
          slot's live region, which was mounted with the sheet. */}
      <MessageSlot
        error={(() => {
          const reason = props.download.submission.failure();
          return reason === null ? '' : INSTALL_FAILURE_TEXT[reason];
        })()}
        reserve={INSTALL_FAILURES}
        attempt={props.download.submission.attempt()}
      >
        Runs on this device. Your voice never leaves it.
      </MessageSlot>
      {/* ui-allow composite: native radios sharing a name rove by themselves. */}
      <div role="radiogroup" aria-label="Voice model size" class="grid grid-cols-3 gap-2">
        <For each={VOICE_TIERS}>
          {(choice) => (
            <ChoiceTile
              name="voice-model-size"
              layout="padded"
              selected={tier() === choice}
              describedBy={`voice-size-${choice}-note`}
              onSelect={() => {
                if (!downloading()) setPicked(choice);
              }}
            >
              <span class="block text-[13px] font-medium leading-5 text-ink">
                {TIER_NAME[choice]}
              </span>
              <span class="block text-[12px] tabular-nums text-body">
                {tierMegabytes(choice)} MB
              </span>
              <span
                id={`voice-size-${choice}-note`}
                class={[
                  'block text-[11.5px]',
                  recommendation() === choice ? 'text-accentink' : 'text-meta',
                ]}
              >
                {recommendation() === choice ? 'Recommended' : TIER_NOTE[choice]}
              </span>
            </ChoiceTile>
          )}
        </For>
      </div>
      <button
        type="button"
        class="btn-primary h-11 overflow-hidden"
        aria-disabled={ariaBool(tier() === null)}
        aria-busy={ariaBool(downloading() || checking())}
        onClick={() => {
          const chosen = tier();
          if (downloading()) stopVoiceModelInstall();
          else if (chosen !== null) void start(chosen);
        }}
      >
        <span aria-hidden="true" hidden={!downloading()} class="absolute inset-0 bg-raised" />
        <span
          aria-hidden="true"
          hidden={!downloading()}
          class="absolute inset-0 origin-left bg-accent transition-transform duration-200 ease-linear motion-reduce:transition-none"
          style={{ transform: `scaleX(${share()})` }}
        />
        <span class="relative tabular-nums">{label()}</span>
      </button>
      <ModelNotice />
    </div>
  );
};

/**
 * The first press on a device with no model offers it, and a failure that
 * needs the user's hand explains itself, with the way out where a download is
 * one. Recognition runs on this device: the model is the only thing ever
 * downloaded, and audio never leaves.
 */
export const VoiceModelSheet: Component<{
  readonly dictation: Dictation;
  readonly view: Accessor<DictationView>;
}> = (props) => {
  // Held here, over the sheet's own life: a download carries on behind a
  // dismissed sheet, and the key works the moment it has finished.
  const download = createModelDownload();
  const open = (): boolean => props.view().offerModel || props.view().failure !== null;
  const failure = (): VoiceFailure | null => props.view().failure;

  function dismiss(): void {
    props.dictation.dismissOffer();
    props.dictation.dismissFailure();
  }

  /** A model that will not load goes first: installed, its size would not download again. */
  async function replace(): Promise<void> {
    await removeVoiceModel();
    props.dictation.offerReplacement();
  }

  return (
    <Sheet open={open()} title="Voice input" onDismiss={dismiss} withoutDone>
      <Show
        when={failure()}
        fallback={
          <ModelOffer
            download={download}
            onInstalled={() => {
              props.dictation.dismissOffer();
              props.dictation.controller.refreshModel();
            }}
          />
        }
      >
        {(reason) => (
          <div class="flex flex-col gap-3 text-[13px] leading-relaxed">
            <p>{FAILURE_TEXT[reason()]}</p>
            <Show when={reason() === 'model'}>
              <button type="button" class="btn-ghost h-11" onClick={() => void replace()}>
                Replace the model
              </button>
            </Show>
          </div>
        )}
      </Show>
    </Sheet>
  );
};

/** The row's failures, each one line under its name. */
const ROW_REMOVE_FAILURE = 'Could not remove it from storage.';
const ROW_INSTALL_FAILURE: Record<ModelFailure, string> = {
  network: 'Download interrupted. Try again.',
  integrity: 'Checksum mismatch; discarded.',
  storage: 'Not enough storage.',
};
const ROW_FAILURES = [ROW_REMOVE_FAILURE, ...Object.values(ROW_INSTALL_FAILURE)];

const RECOMMENDATION_ID = 'voice-model-recommendation';

function recommendationText(recommendation: Recommendation): string {
  if (recommendation === 'checking') return 'Checking which size this device runs best…';
  if (recommendation === null) return 'Could not check which size this device runs best.';
  return recommendation === 'large'
    ? 'Large is recommended: this device keeps up with it.'
    : `${TIER_NAME[recommendation]} is recommended: this device is too slow for Large.`;
}

/**
 * Keyboard settings' voice model row: which size is on this device, the three
 * sizes to choose from, and the way to take it off. Device state, outside the
 * account's keyboard settings; the terminal's keyboard rechecks it each time it
 * is shown. Choosing a size downloads it beside the one installed, which keeps
 * working until the new one is verified and then makes way for it. The line under
 * the sizes names the one this device runs best. A download the keyboard's offer
 * started is joined, not doubled. A stopped or interrupted one keeps what
 * arrived: its size continues it, and Remove takes it off.
 */
export const VoiceModelRow: Component = () => {
  const [status, setStatus] = createOptimistic(() => voiceModelStatus());
  const recommendation = createRecommendation();
  const installed = (): VoiceTier | null => status().installed;
  const { received, tier: downloadingTier, submission: download, install } = createModelDownload();
  const removal = createSubmission(
    async (): Promise<Answer<'storage'>> =>
      (await removeVoiceModel()) ? DONE : refused('storage'),
  );
  const busy = (): boolean => download.pending() || removal.pending();
  const remove = action(function* () {
    // The row shows one failure: the attempt that runs now replaces the other's.
    download.clear();
    setStatus((current) => ({ ...current, installed: null, part: null }));
    yield removal.submit();
    // What is on the device now, whether or not the removal went through.
    refresh(status);
  });

  async function choose(tier: VoiceTier): Promise<void> {
    if (busy() || installed() === tier) return;
    removal.clear();
    await install(tier, partOf(status(), tier));
    refresh(status);
  }

  onSettled(() => {
    // The keyboard's offer may have started one: this joins it and shows it.
    const running = installingVoiceTier();
    if (running !== null) void install(running, 0).then(() => refresh(status));
  });

  /** Something of a model is here: a set, or what an unfinished download left. */
  const removable = (): boolean => installed() !== null || status().part !== null;

  const failure = (): string => {
    const installFailure = download.failure();
    if (installFailure !== null) return ROW_INSTALL_FAILURE[installFailure];
    return removal.failure() === null ? '' : ROW_REMOVE_FAILURE;
  };

  const summary = (): string => {
    if (download.pending()) {
      const tier = downloadingTier();
      return `Downloading ${TIER_NAME[tier]} · ${megabytes(received())} of ${tierMegabytes(tier)} MB`;
    }
    const current = installed();
    if (current !== null) {
      return `${TIER_NAME[current]} · ${tierMegabytes(current)} MB · on this device`;
    }
    const part = status().part;
    return part === null
      ? 'Not downloaded'
      : `${TIER_NAME[part.tier]} · ${megabytes(part.received)} of ${tierMegabytes(part.tier)} MB here`;
  };

  return (
    <div class="pref-row flex-wrap">
      <div class="min-w-0 flex-1">
        <span class="pref-name">Voice model</span>
        {/* `pref-sub`'s type without its `block`: a display utility outranks
            the slot's grid, and its messages would stack instead of sharing
            one line. */}
        <MessageSlot
          class="mt-px text-[12px] text-meta frame:text-[14px] tabular-nums"
          error={failure()}
          reserve={ROW_FAILURES}
          attempt={download.attempt() + removal.attempt()}
        >
          <Loading fallback="Checking this device…">{summary()}</Loading>
        </MessageSlot>
      </div>
      {/* Always rendered, so the press that removes the model leaves focus on
          a control that is still there; with nothing installed it takes no
          press and the line beside it says why. A running download turns it
          into Stop, in the same cell. */}
      <Loading fallback={null}>
        <button
          type="button"
          aria-disabled={ariaBool(!download.pending() && (removal.pending() || !removable()))}
          aria-busy={ariaBool(removal.pending())}
          class={[
            'focusable shrink-0 min-h-[44px] cursor-pointer rounded-sm border-none bg-transparent px-[10px] text-[13px] font-medium active:bg-lifted aria-disabled:(cursor-default text-meta active:bg-transparent)',
            download.pending() ? 'text-accentink' : 'text-badink',
          ]}
          onClick={() => {
            if (download.pending()) stopVoiceModelInstall();
            else if (!removal.pending() && removable()) void remove();
          }}
        >
          <span class="swap-inline">
            <span data-on={!download.pending()}>Remove</span>
            <span data-on={download.pending()}>Stop</span>
          </span>
        </button>
      </Loading>
      {/* The sizes, one Tab stop with arrows. Pressing one downloads it; the
          pressed one is on this device. */}
      <Loading fallback={null}>
        <div
          role="toolbar"
          aria-label="Voice model size"
          class="mt-2 grid w-full grid-cols-3 gap-1 rounded-md border border-solid border-edge p-1"
          ref={rovingFocus({ axis: 'horizontal' })}
        >
          <For each={VOICE_TIERS}>
            {(tier) => (
              <button
                type="button"
                data-roving-item=""
                data-voice-tier={tier}
                aria-pressed={ariaBool(installed() === tier)}
                aria-disabled={ariaBool(busy())}
                aria-busy={ariaBool(download.pending() && downloadingTier() === tier)}
                aria-describedby={recommendation() === tier ? RECOMMENDATION_ID : undefined}
                onClick={() => void choose(tier)}
                class={[
                  'focusable flex cursor-pointer flex-col items-center rounded-sm border border-solid py-2 [@media(pointer:coarse)]:min-h-11 aria-disabled:cursor-default',
                  installed() === tier
                    ? 'border-edge bg-lifted text-ink'
                    : 'border-transparent bg-transparent text-meta',
                ]}
              >
                <span class="text-[12px] font-semibold">{TIER_NAME[tier]}</span>
                <span class="text-[11px] tabular-nums">{tierMegabytes(tier)} MB</span>
              </button>
            )}
          </For>
        </div>
        <p id={RECOMMENDATION_ID} class="mt-1 w-full text-[12px] text-meta">
          {recommendationText(recommendation())}
        </p>
        <ModelNotice />
      </Loading>
    </div>
  );
};
