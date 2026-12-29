import { type Component, createEffect, For, onSettled } from 'solid-js';

import ChoiceTile from '../components/ChoiceTile';
import MessageSlot from '../components/MessageSlot';
import ToggleSwitch from '../components/ToggleSwitch';
import { createSubmission, DONE, refused } from '../lib/submission';
import {
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  TERMINAL_FONT_SIZE_STEP,
  TERMINAL_LINE_HEIGHT,
  type TerminalAppearance,
} from '../terminal/appearance';
import { TERMINAL_FONTS, type TerminalFontFamily } from '../terminal/fonts';
import type { TerminalNotificationState } from '../terminal/notifications';
import {
  rgbCss,
  TERMINAL_THEMES,
  type TerminalTheme,
  type TerminalThemeId,
} from '../terminal/themes';

const NOTIFICATION_CHANGE_ERROR = 'Could not change notifications. Try again.';
const NOTIFICATION_DESCRIPTION = 'When this tab is in the background';
const NOTIFICATION_DESCRIPTION_ID = 'terminal-bell-description';

/**
 * Why the bell's switch cannot be thrown, said where its description is and
 * linked to it, so the switch is reached and explained rather than skipped.
 */
const NOTIFICATION_UNAVAILABLE: Partial<Record<TerminalNotificationState, string>> = {
  denied: 'Blocked in browser settings',
  'not-installed': 'Install the app to allow notifications',
  unsupported: 'This browser cannot show notifications',
};

/** The gap kept between the pinned preview and a control scrolled up to it. */
const PREVIEW_CLEARANCE_PX = 8;
const previewLoadedFonts = new Set<string>();

interface Props {
  readonly terminalAppearance: TerminalAppearance;
  readonly terminalNotificationState: TerminalNotificationState;
  onTerminalFontSizeChange(fontSize: number): void;
  onTerminalNotificationsDisable(): Promise<void>;
  onTerminalNotificationsEnable(): Promise<void>;
  onTerminalThemeChange(themeId: TerminalThemeId): void;
}

/**
 * What the grid looks like: its theme and the size of its text, and the one
 * notification the terminal can raise. The face is stated, not offered: there
 * is one.
 *
 * The preview is pinned to the top of the tab and every control below it writes
 * straight through, so a choice is seen in the thing it changes rather than
 * described beside it.
 */
const TerminalSettings: Component<Props> = (props) => {
  const notifications = createSubmission(async (enabled: boolean) => {
    try {
      if (enabled) await props.onTerminalNotificationsEnable();
      else await props.onTerminalNotificationsDisable();
      return DONE;
    } catch {
      return refused(NOTIFICATION_CHANGE_ERROR);
    }
  });

  createEffect(
    () => props.terminalAppearance.fontFamilyId,
    (fontFamilyId) => {
      loadPreviewFont(TERMINAL_FONTS[fontFamilyId]);
    },
  );

  return (
    <>
      <TerminalPreview appearance={props.terminalAppearance} />

      <section class="pref-section">
        <h2 id="terminal-theme-heading" class="pref-heading">
          Theme
        </h2>
        {/* One choice of several: native radios, so the group is one Tab stop
            and the arrows choose as they move, with nothing to keep in step.
            ui-allow composite: native radios sharing a name rove by themselves. */}
        <div
          role="radiogroup"
          aria-labelledby="terminal-theme-heading"
          class="grid grid-cols-2 gap-x-3 gap-y-4 frame:grid-cols-4"
        >
          <For each={Object.entries(TERMINAL_THEMES)}>
            {([id, theme]) => (
              <ThemeSwatch
                theme={theme}
                selected={props.terminalAppearance.themeId === id}
                onSelect={() => props.onTerminalThemeChange(id as TerminalThemeId)}
              />
            )}
          </For>
        </div>
      </section>

      <section class="pref-section">
        <h2 class="pref-heading">Text</h2>
        <div class="pref-group">
          <div class="pref-row">
            <span class="pref-name min-w-0 flex-1">Font</span>
            <span class="pref-value">
              {fontFamilyLabel(TERMINAL_FONTS[props.terminalAppearance.fontFamilyId].name)}
            </span>
          </div>
          <div class="pref-row flex-wrap gap-y-1">
            <span class="pref-name min-w-0 flex-1">Size</span>
            <span class="pref-value">{props.terminalAppearance.fontSize} px</span>
            {/* The two letters are the ends of the scale, drawn rather than
                numbered: the number that matters is the one chosen, above. */}
            <div class="flex w-full items-center gap-3 text-meta">
              <span aria-hidden="true" class="text-[12px] font-medium leading-none">
                A
              </span>
              <FontSizeSlider
                fontSize={props.terminalAppearance.fontSize}
                onChange={props.onTerminalFontSizeChange}
              />
              <span aria-hidden="true" class="text-[19px] font-medium leading-none">
                A
              </span>
            </div>
          </div>
        </div>
      </section>

      <section class="pref-section">
        <h2 class="pref-heading">Notifications</h2>
        <div class="pref-group">
          <div class="pref-row">
            <div class="min-w-0 flex-1">
              <span class="pref-name">Terminal bell</span>
              <MessageSlot
                id={NOTIFICATION_DESCRIPTION_ID}
                error={notifications.failure() ?? ''}
                reserve={[
                  NOTIFICATION_CHANGE_ERROR,
                  NOTIFICATION_DESCRIPTION,
                  ...Object.values(NOTIFICATION_UNAVAILABLE),
                ]}
                class="pref-caption"
              >
                {NOTIFICATION_UNAVAILABLE[props.terminalNotificationState] ??
                  NOTIFICATION_DESCRIPTION}
              </MessageSlot>
            </div>
            <ToggleSwitch
              label="Terminal bell notifications"
              checked={props.terminalNotificationState === 'enabled'}
              disabled={notificationSwitchDisabled(props.terminalNotificationState)}
              describedBy={
                notificationSwitchDisabled(props.terminalNotificationState)
                  ? NOTIFICATION_DESCRIPTION_ID
                  : undefined
              }
              busy={notifications.pending()}
              onChange={(enabled) => {
                if (!notifications.pending()) void notifications.submit(enabled);
              }}
            />
          </div>
        </div>
      </section>
    </>
  );
};

export default TerminalSettings;

/**
 * Font size in whole-pixel stops, drawn rather than themed.
 *
 * The track, its filled portion and its stops are elements so both engines
 * paint the same slider out of the palette; the native input stays on top,
 * transparent apart from its thumb, so pointer capture, touch, and the arrow
 * keys remain the browser's job. The thumb utilities are spelled out per engine
 * rather than shared through a constant because UnoCSS extracts class names
 * from the source text — an interpolated string generates no CSS at all.
 */
const SLIDER_THUMB_PX = 14;

/**
 * Every size the thumb can rest on. Each one is marked on the track, so the
 * slider shows where it will stop before it is dragged, and a step under the
 * finger is a step across a mark rather than an unexplained jump.
 */
const FONT_SIZE_STOPS = Array.from(
  { length: (MAX_TERMINAL_FONT_SIZE - MIN_TERMINAL_FONT_SIZE) / TERMINAL_FONT_SIZE_STEP + 1 },
  (_, index) => MIN_TERMINAL_FONT_SIZE + index * TERMINAL_FONT_SIZE_STEP,
);

const FontSizeSlider: Component<{ fontSize: number; onChange: (fontSize: number) => void }> = (
  props,
) => {
  // Where the thumb's centre sits at `size`: it travels between half a thumb in
  // from each end, so the filled track and the stops have to as well rather
  // than reach the element edge.
  const along = (size: number): string => {
    const fraction =
      (size - MIN_TERMINAL_FONT_SIZE) / (MAX_TERMINAL_FONT_SIZE - MIN_TERMINAL_FONT_SIZE);
    return `calc(${SLIDER_THUMB_PX / 2}px + ${fraction} * (100% - ${SLIDER_THUMB_PX}px))`;
  };

  return (
    // 44px tall, so a finger lands on it, and pulled back over the row's padding
    // by the 20px that is more than the row needs.
    <div class="relative -my-[10px] flex h-11 min-w-0 flex-1 items-center">
      <div class="pointer-events-none absolute inset-x-0 h-[4px] rounded-full bg-lifted" />
      <div
        class="pointer-events-none absolute left-0 h-[4px] rounded-full bg-accentlt"
        style={{ width: along(props.fontSize) }}
      />
      {FONT_SIZE_STOPS.map((size) => (
        <span
          aria-hidden="true"
          class={[
            'pointer-events-none absolute h-[2px] w-[2px] -translate-x-1/2 rounded-full',
            size <= props.fontSize ? 'bg-white/45' : 'bg-line3',
          ]}
          style={{ left: along(size) }}
        />
      ))}
      <input
        type="range"
        min={MIN_TERMINAL_FONT_SIZE}
        max={MAX_TERMINAL_FONT_SIZE}
        step={TERMINAL_FONT_SIZE_STEP}
        value={props.fontSize}
        aria-label="Terminal font size"
        aria-valuetext={`${props.fontSize} pixels`}
        onInput={(event) => props.onChange(event.currentTarget.valueAsNumber)}
        class="focusable tap-transparent relative m-0 h-11 w-full cursor-pointer appearance-none bg-transparent [&::-webkit-slider-runnable-track]:(h-[4px] bg-transparent) [&::-webkit-slider-thumb]:(mt-[-5px] h-[14px] w-[14px] cursor-pointer appearance-none rounded-full border-none bg-white shadow-[0_1px_2px_rgba(0,0,0,0.45)]) [&::-moz-range-track]:(h-[4px] bg-transparent) [&::-moz-range-progress]:bg-transparent [&::-moz-range-thumb]:(h-[14px] w-[14px] cursor-pointer appearance-none rounded-full border-none bg-white shadow-[0_1px_2px_rgba(0,0,0,0.45)])"
      />
    </div>
  );
};

/**
 * The grid as it will look, pinned to the top of the tab so it stays in view
 * while the controls that change it scroll under it.
 *
 * Pinned, it covers the top of the scroller, so the scroller's
 * `scroll-padding-top` is kept at its height: a tile focused by the keyboard
 * on the way up, or a control scrolled into view, stops below it rather than
 * under it. Measured, because the preview's height follows the font size.
 */
const TerminalPreview: Component<{ appearance: TerminalAppearance }> = (props) => {
  const theme = () => TERMINAL_THEMES[props.appearance.themeId];
  const font = () => TERMINAL_FONTS[props.appearance.fontFamilyId];
  let previewEl!: HTMLElement;

  onSettled(() => {
    const scroller = previewEl.parentElement;
    if (scroller === null) return;
    const observer = new ResizeObserver(() => {
      scroller.style.scrollPaddingTop = `${previewEl.offsetHeight + PREVIEW_CLEARANCE_PX}px`;
    });
    observer.observe(previewEl);
    return () => {
      observer.disconnect();
      scroller.style.scrollPaddingTop = '';
    };
  });

  return (
    // The band behind the grid is the pane's own ground, to its edges, so what
    // scrolls under the pinned preview is gone before it reaches the corners.
    // Sticky insets count from inside the pane's 20 px of padding, so the band
    // takes that back to pin at the pane's edge.
    <section
      ref={previewEl}
      aria-label="Preview"
      class="sticky -top-5 z-10 -mx-4 -mb-3 -mt-5 shrink-0 bg-ground px-4 pb-3 pt-5"
    >
      <div
        class="relative overflow-hidden rounded-md corner-smooth px-4 py-[14px] shadow-[inset_0_0_0_1px_rgba(255,255,255,0.07)]"
        style={{
          color: rgbCss(theme().foreground),
          'background-color': rgbCss(theme().background),
          'font-family': `'${font().name}', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`,
          'font-size': `${props.appearance.fontSize}px`,
          'line-height': TERMINAL_LINE_HEIGHT,
        }}
      >
        <PreviewLine theme={theme()} command="merkur status" />
        <div>
          <span style={{ color: rgbCss(theme().palette[2] ?? theme().foreground) }}>online</span>
          <span> tunnel ready </span>
          <span style={{ color: rgbCss(theme().palette[4] ?? theme().foreground) }}>42ms</span>
        </div>
        <div>
          <span style={{ color: rgbCss(theme().palette[3] ?? theme().foreground) }}>~/project</span>
          <span> </span>
          <span style={{ color: rgbCss(theme().palette[5] ?? theme().foreground) }}>main</span>
        </div>
        <PreviewLine theme={theme()} command="bun run dev" active />
      </div>
    </section>
  );
};

/**
 * One theme as a few lines of terminal in its own colours, the colours being
 * the whole of the choice. The chosen one wears the accent around the picture,
 * a gap clear of it, so the ring never tints the theme it is around.
 */
const ThemeSwatch: Component<{
  readonly theme: TerminalTheme;
  readonly selected: boolean;
  onSelect(): void;
}> = (props) => {
  const ink = (index: number): string =>
    rgbCss(props.theme.palette[index] ?? props.theme.foreground);
  return (
    <ChoiceTile
      name="terminal-theme"
      layout="bare"
      selected={props.selected}
      onSelect={() => props.onSelect()}
    >
      <div
        aria-hidden="true"
        class={[
          'overflow-hidden whitespace-nowrap rounded-md corner-smooth px-3 py-[10px] font-mono text-[11px] leading-[1.5]',
          props.selected
            ? 'shadow-[0_0_0_2px_var(--ground),0_0_0_4px_var(--accent)]'
            : 'shadow-[inset_0_0_0_1px_var(--line2)]',
        ]}
        style={{
          color: rgbCss(props.theme.foreground),
          'background-color': rgbCss(props.theme.background),
        }}
      >
        <div>
          <span style={{ color: ink(5) }}>$</span> <span style={{ color: ink(2) }}>ls</span>
        </div>
        <div>
          <span style={{ color: ink(4) }}>src</span> <span style={{ color: ink(3) }}>docs</span>{' '}
          <span style={{ color: ink(1) }}>log</span>
        </div>
        <div>
          <span style={{ color: ink(5) }}>$</span>{' '}
          <span
            class="inline-block h-[1.1em] w-[0.55em] translate-y-[0.2em] rounded-[1px]"
            style={{ 'background-color': rgbCss(props.theme.cursor) }}
          />
        </div>
      </div>
      <span
        class={[
          'mt-[9px] block text-center text-[13px] font-medium leading-5 transition-[color] duration-tint [overflow-wrap:anywhere] motion-reduce:transition-none',
          props.selected ? 'text-ink' : 'text-meta group-hover:text-body',
        ]}
      >
        {themeLabel(props.theme.name)}
      </span>
    </ChoiceTile>
  );
};

const PreviewLine: Component<{ theme: TerminalTheme; command: string; active?: boolean }> = (
  props,
) => (
  <div>
    <span style={{ color: rgbCss(props.theme.palette[5] ?? props.theme.foreground) }}>$ </span>
    <span style={{ color: rgbCss(props.theme.palette[2] ?? props.theme.foreground) }}>
      {props.command}
    </span>
    <ShowCursor when={props.active === true} theme={props.theme} />
  </div>
);

const ShowCursor: Component<{ when: boolean; theme: TerminalTheme }> = (props) => (
  <span
    class="ml-1 inline-block h-[1em] w-[0.42em] translate-y-[0.15em] rounded-[1px]"
    style={{
      opacity: props.when ? 1 : 0,
      'background-color': rgbCss(props.theme.cursor),
    }}
  />
);

function themeLabel(name: string): string {
  return name.replace(/^Catppuccin\s+/, '');
}

function fontFamilyLabel(name: string): string {
  return name.replace(/\s+Nerd Font$/, '');
}

function notificationSwitchDisabled(state: TerminalNotificationState): boolean {
  return state === 'unsupported' || state === 'not-installed' || state === 'denied';
}

function loadPreviewFont(font: TerminalFontFamily): void {
  if (!('fonts' in document) || previewLoadedFonts.has(font.name)) {
    return;
  }

  previewLoadedFonts.add(font.name);
  // The preview renders ASCII sample lines and the family name, all of which
  // the boot face covers. Using the full regular face here meant a ~1MB
  // download the moment settings opened, competing with the promotion fetch.
  const face = new FontFace(font.name, `url(${font.boot})`);
  document.fonts.add(face);
  void face.load().catch(() => undefined);
}
