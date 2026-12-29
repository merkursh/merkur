import { ORB_STILL_DATA_URI } from '@merkur/quicksilver/assets';
import { cssEase, TRAVEL_EASE } from '@merkur/quicksilver/motion';
import { presetQuicksilver } from '@merkur/quicksilver/preset';
import {
  COLORS,
  DESK_FIELD,
  DISPLAY_STACK,
  FIELD_DOT_PITCH,
  FRAME_BREAKPOINT,
} from '@merkur/quicksilver/tokens';
import presetUno from '@unocss/preset-uno';
import { defineConfig, transformerVariantGroup } from 'unocss';

/**
 * The app's layer over Quicksilver: the shell's own preflight (the desk, the
 * boot splash, the element resets, the row rules and the view transitions),
 * the app's shortcuts and its few rules. The tokens, the base preflight and
 * the shared controls and surfaces are `presetQuicksilver()`.
 *
 * The desk the app sits on is Quicksilver's field (`DESK_FIELD`): above the
 * `frame` breakpoint the app is a card on it, and the card is not, so the card
 * reads as a smooth black slab resting on a bench mat rather than a rectangle
 * drawn on nothing.
 *
 * Where it shows is split at that breakpoint. From `frame` up it is under
 * every phase, splash included, because the orb and the frame are objects on
 * a desk there. Below it the body stays flat `ground` and the field shows
 * behind the login, and behind the splash only when the boot is heading for
 * the login (`data-boot="fresh"`, guessed by `createAppController` from the
 * device-list cache before the refresh round trip): a splash that is about
 * to become the machine list stays black like the frame that follows it, so
 * neither arrival changes the ground under the orb.
 *
 * It is painted by `body::before` in the preflight, a fixed pseudo-element
 * that never moves, never scrolls and is never animated except in opacity —
 * not by the body's own background and not by the login phase layer. The
 * phone's login layer scales and fades on entry and scrolls under the
 * keyboard, and putting a texture on it flashed white on iOS: WebKit tiles a
 * composited layer and shows the tiles unpainted until the texture has been
 * rasterised into them, and a scale re-rasterises every tile. The body's own
 * background cannot carry it either, because toggling it with the phase
 * snaps the desk away under the login card's exit cross-fade; the
 * pseudo-element fades in the same 160 ms the phase layers do.
 */
export default defineConfig({
  presets: [presetUno(), presetQuicksilver()],
  transformers: [transformerVariantGroup()],
  preflights: [
    {
      getCSS: () => `
        /*
         * The desk. See the note on the desk above this config for why it is
         * this pseudo-element and nothing else. First in the body, so every
         * fixed layer the app adds paints over it without a z-index.
         */
        body.app-body::before {
          content: '';
          position: fixed;
          inset: 0;
          pointer-events: none;
          background-image: ${DESK_FIELD};
          background-size: ${FIELD_DOT_PITCH} ${FIELD_DOT_PITCH}, auto;
          opacity: 0;
          transition: opacity 160ms ease;
        }
        body.app-body[data-phase='auth']::before,
        body.app-body[data-phase='bootstrapping'][data-boot='fresh']::before {
          opacity: 1;
        }
        @media (min-width: ${FRAME_BREAKPOINT}) {
          body.app-body::before {
            opacity: 1;
            transition: none;
          }
        }
        @media (prefers-reduced-motion: reduce) {
          body.app-body::before {
            transition: none;
          }
        }

        /*
         * The initial value of border-style is "none", so a width-only utility
         * such as border-2 draws NOTHING: it sets a width against a style that
         * refuses to paint. Every reset in this family therefore seeds
         * border-width 0 with border-style solid, and this app hand-rolled its
         * reset and omitted it — which is why all three loading spinners were
         * invisible and why borders across the app did not match the
         * specification, where every control writes a 1px solid edge. The width
         * stays 0, so nothing gains an edge it did not ask for; what changes is
         * that asking for one now works.
         */
        *,
        *::before,
        *::after {
          box-sizing: border-box;
          border-width: 0;
          border-style: solid;
          border-color: currentColor;
        }

        /*
         * The document as an installed app rather than a page. A double tap
         * never zooms, so a tap fires at once without waiting to see whether a
         * second one follows; pinch zoom stays. The root never rubber-bands or
         * pulls to refresh: every phase is a fixed layer that owns its own
         * scrolling, and the root has nothing to scroll. Landscape does not
         * inflate the type.
         */
        html {
          touch-action: manipulation;
          overscroll-behavior: none;
          -webkit-text-size-adjust: 100%;
          text-size-adjust: 100%;
        }

        /*
         * The type layer, and the one place the app's base measure is set.
         * 14px/1.6 is the compact baseline. Desktop frames raise that baseline
         * through the shared shortcuts below: the extra room should buy
         * legibility rather than preserve phone-sized type in a wide viewport.
         */
        body {
          margin: 0;
          font-family: var(--ui);
          font-size: 14px;
          line-height: 1.6;
          letter-spacing: -0.005em;
          -webkit-font-smoothing: antialiased;
          -webkit-tap-highlight-color: transparent;
        }

        /*
         * JetBrains Mono has a markedly larger x-height than Geist, so 11px of
         * mono beside 13px of sans reads HEAVIER than the sans it is
         * subordinate to. Equalising the x-height rather than the em box is
         * what keeps a row's metadata quieter than its name.
         */
        .font-mono,
        .eyebrow,
        .row-meta,
        .row-num,
        .kbd,
        .pref-stat,
        code,
        kbd,
        samp {
          font-size-adjust: ex-height 0.47;
        }

        /*
         * Boot splash, in the shell HTML rather than in Solid so it paints
         * before any script runs. Matches SplashScreen's layout exactly — same
         * 96px orb box, same gap, same wordmark — so the handoff to the live
         * orb moves nothing. Removed by main.tsx once Solid has mounted.
         */
        #boot-splash {
          position: fixed;
          inset: 0;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          gap: 1rem;
        }

        /*
         * The orb at rest: one captured frame of the shader itself, not a
         * gradient standing in for it. The surface is displaced noise and a
         * hand-written approximation reads as a different mark beside the live
         * one.
         *
         * The still carries the shader's own alpha, so the splash paints no
         * ground of its own: whatever the page body shows — the desk from
         * the frame breakpoint up, flat ground below it — is there from the
         * first frame. The earlier JPEG still was flattened onto the flat
         * ground colour, and keeping the splash exact meant painting that
         * colour over the desk and revealing the field only as the login
         * faded in. The still is the splash's alone: the login and
         * machine-list orbs draw over a slab with nothing to cover.
         *
         * Never screenshot the canvas over the running app: that bakes the
         * soft edge against whatever happened to be behind it, which showed up
         * as a grey ring around the sphere. \`scripts/capture-orb-still.ts\`
         * makes the whole ancestor chain transparent first.
         */
        .orb-rest {
          border-radius: 50%;
          background-image: url("${ORB_STILL_DATA_URI}");
          background-size: cover;
          background-position: center;
        }

        /*
         * The mark dissolves in rather than appearing.
         *
         * The splash exists to paint before any script runs, so the still lands
         * on the very first frame — and against a black ground a fully formed
         * sphere arriving in one frame reads as a flash, especially when the
         * whole splash is only on screen for a few hundred milliseconds. A
         * short fade costs nothing on the boot path: it is a compositor-only
         * animation on an element that is already there. When Solid mounts
         * before it ends, \`main.tsx\` carries it onto the splash's own orb at
         * the time it had reached.
         */
        #boot-splash-orb {
          width: 96px;
          height: 96px;
          animation: boot-orb-in 260ms cubic-bezier(0.23, 1, 0.32, 1) both;
        }

        @keyframes boot-orb-in {
          from {
            opacity: 0;
            transform: scale(0.94);
          }
          to {
            opacity: 1;
            transform: none;
          }
        }

        @media (prefers-reduced-motion: reduce) {
          #boot-splash-orb {
            animation: none;
          }
        }

        /*
         * The same wordmark the sign-in card sets (the \`wordmark\` shortcut),
         * written out here because the shell HTML cannot carry a utility class
         * that has not been generated yet. The face is preloaded from the
         * shell's head, so the first paint has it on a warm cache and swaps
         * within the splash on a cold one, never at the handoff.
         */
        #boot-splash-word {
          font-family: ${DISPLAY_STACK};
          font-size: 36px;
          font-weight: 400;
          line-height: 1;
          letter-spacing: -0.02em;
          color: ${COLORS.ink};
        }
        @media (min-width: ${FRAME_BREAKPOINT}) {
          #boot-splash-word {
            font-size: 40px;
          }
        }

        p,
        pre,
        h1,
        h2,
        h3,
        h4,
        h5,
        h6 {
          margin: 0;
        }

        /*
         * A UA-styled control inherits nothing: Chrome hands a <button> 13.33px
         * Arial with its own letter-spacing, so a button whose class does not
         * set a size renders in a different face from the label beside it.
         */
        button,
        input,
        optgroup,
        select,
        textarea {
          font-family: inherit;
          font-size: inherit;
          font-weight: inherit;
          line-height: inherit;
          letter-spacing: inherit;
          color: inherit;
        }

        /*
         * iOS zooms the page when a field it is focusing is set under 16px, and
         * an installed PWA is not exempt. Coarse pointers get the larger field
         * rather than the app getting a zoom it never asked for.
         *
         * Keyed on .field, which is the class the element actually carries.
         * A shortcut's *name* is what lands in the DOM and what UnoCSS emits
         * the expanded declarations for, so a rule keyed on a name that only
         * appears inside another shortcut's expansion matches nothing — which
         * is why the button hit area moved into the shortcut itself.
         */
        @media (pointer: coarse) {
          .field {
            height: 44px;
            font-size: 16px;
          }

          /* A finger's floor for the controls that are not \`btn\` (which carries
             its own 44px hit area): menu rows and settings tabs. */
          .btn-menuitem,
          .tab {
            min-height: 44px;
          }
        }

        /*
         * The same floor for every other control that takes text, which is
         * what lets the viewport leave zoom on. The terminal's touch input is
         * a hidden textarea that inherits the body's 14px, and without the
         * floor every native-keyboard open would zoom the whole terminal.
         * Important, because a size utility on a field outranks an element
         * selector and would put it back under 16px.
         */
        @media (pointer: coarse) {
          input:not([type='range'], [type='checkbox'], [type='radio']),
          textarea,
          select {
            font-size: 16px !important;
          }
        }

        /*
         * Key caps and key hints teach a keyboard. Where the primary pointer is
         * a finger there is usually no keyboard to teach, and the caps are
         * noise on a phone-sized screen, so they go. Important, because the
         * hints are flex items whose display utilities would otherwise win.
         */
        @media (pointer: coarse) {
          .keys-only {
            display: none !important;
          }
        }

        /*
         * A scroller fades over 28px at an edge only while content continues
         * past it, and the edge is hard again at the end. The scroll position
         * drives the fade directly (a scroll-driven animation of two
         * registered lengths), so it costs no script and no layout read per
         * scroll, and a box that does not overflow has an inactive timeline and
         * no fade at all. \`scroll-padding\` keeps a row brought into view by the
         * keyboard or \`scrollIntoView\` clear of the faded band. \`.scroll-fade\`
         * is vertical, \`.scroll-fade-x\` horizontal.
         */
        @property --fade-start {
          syntax: '<length>';
          inherits: false;
          initial-value: 0px;
        }
        @property --fade-end {
          syntax: '<length>';
          inherits: false;
          initial-value: 0px;
        }
        @keyframes fade-start-in {
          from { --fade-start: 0px; }
          to { --fade-start: 28px; }
        }
        @keyframes fade-end-out {
          from { --fade-end: 28px; }
          to { --fade-end: 0px; }
        }
        .scroll-fade {
          scroll-padding-block: 28px;
        }
        .scroll-fade-x {
          scroll-padding-inline: 28px;
        }
        @supports (animation-timeline: scroll()) {
          .scroll-fade,
          .scroll-fade-x {
            animation: fade-start-in linear both, fade-end-out linear both;
            animation-range: 0 28px, calc(100% - 28px) 100%;
          }
          .scroll-fade {
            animation-timeline: scroll(self block), scroll(self block);
            mask-image: linear-gradient(to bottom, transparent, #000 var(--fade-start), #000 calc(100% - var(--fade-end)), transparent);
          }
          .scroll-fade-x {
            animation-timeline: scroll(self inline), scroll(self inline);
            mask-image: linear-gradient(to right, transparent, #000 var(--fade-start), #000 calc(100% - var(--fade-end)), transparent);
          }
        }

        /*
         * Every row separator is a pseudo-element inset past the status column,
         * so the rule starts where the text does. The cursor row suppresses its
         * own and its successor's: a highlighted row is bounded by its ring,
         * and a hairline crossing that ring reads as a seam through it.
         */
        .device-row + .device-row::before {
          content: '';
          position: absolute;
          left: 38px;
          right: 12px;
          top: 0;
          height: 1px;
          background: ${COLORS.line1};
        }
        .pref-row + .pref-row::before,
        .pref-row + .pref-form::before,
        .pref-form + .pref-row::before {
          content: '';
          position: absolute;
          left: 14px;
          right: 14px;
          top: 0;
          height: 1px;
          background: ${COLORS.line1};
        }
        .session-row + .session-row::before {
          left: 40px;
        }
        .device-row.is-cursor::before,
        .device-row.is-cursor + .device-row::before {
          opacity: 0;
        }

        /*
         * The status sprite. One 14px glyph in currentColor for every machine
         * state, so a row's status column is exactly one width whatever it says
         * — a dot that becomes a spinner that becomes a cross would reflow the
         * name beside it in a cell whose whole purpose is that nothing shifts.
         */
        .st {
          display: block;
          width: 14px;
          height: 14px;
          flex: none;
        }
        .st--conn { color: ${COLORS.accentlt}; }
        .st--ok { color: ${COLORS.ok}; }
        .st--warn { color: ${COLORS.warn}; }
        .st--off { color: ${COLORS.meta}; }
        .st--bad { color: ${COLORS.bad}; }
        .st--busy {
          color: ${COLORS.accentlt};
          animation: st-pulse 1.6s ease infinite;
        }

        @keyframes st-pulse {
          0%, 100% { opacity: 1; }
          50% { opacity: 0.42; }
        }

        @media (prefers-reduced-motion: reduce) {
          .st--busy { animation: none; }
        }

        /*
         * The disclosure that holds the link command. Its marker is replaced by
         * the chevron in the hint bar, which rotates rather than appearing
         * twice.
         */
        summary { list-style: none; }
        summary::-webkit-details-marker { display: none; }

        /*
         * The terminal selection layer is transparent text laid over the WebGL
         * grid so the browser can own selection and copy. Only the highlight is
         * meant to be seen, painted over the glyphs beneath, so the text itself
         * stays invisible even while selected. This has to live here rather than
         * on the element: CSP is \`style-src 'self'\`, and a pseudo-element rule
         * cannot be written through CSSOM the way the layer's other styles are.
         */
        .terminal-selection-layer ::selection,
        .terminal-selection-layer::selection {
          background: rgba(127, 90, 240, 0.32);
          color: transparent;
        }

        /* Forced colours would repaint that transparent text in a system colour,
           a second copy of the terminal drawn over the canvas glyphs. */
        @media (forced-colors: active) {
          .terminal-selection-layer {
            forced-color-adjust: none;
          }
        }

        /*
         * The one spinner. Two border colours on one ring, and deliberately NOT
         * written as border-line3 plus border-t-ink: those two utilities share
         * a single --un-border-opacity, so whichever the generator emits last
         * sets the alpha for BOTH and the ring came out a uniform opaque white
         * — a circle with no visible head, which reads as a spinner that is not
         * spinning. It is the only feedback the connecting card gives, so it
         * has to be a fact rather than an emergent property of utility order.
         *
         * 0.8s, which is the specified rate: at 1s a 14px ring reads as
         * drifting rather than working.
         */
        .spinner {
          display: block;
          flex: none;
          border-radius: 9999px;
          border: 2px solid ${COLORS.line3};
          border-top-color: ${COLORS.ink};
          animation: spinner-turn 0.8s linear infinite;
        }

        /* On a filled control the track has to clear the fill, not the panel. */
        .spinner--on-fill {
          border-color: rgba(255, 255, 255, 0.28);
          border-top-color: #ffffff;
        }

        @keyframes spinner-turn {
          to {
            transform: rotate(360deg);
          }
        }

        /* Forced colours paint all four sides one colour, and a uniform ring
           turning shows no motion. */
        @media (forced-colors: active) {
          .spinner {
            forced-color-adjust: none;
            border-color: GrayText;
            border-top-color: CanvasText;
          }
        }

        @media (prefers-reduced-motion: reduce) {
          .spinner {
            animation: none;
          }
        }

        /*
         * The disclosure's own marker, rotated by the element's open state
         * rather than by anything Solid has to track. The summary's own list
         * marker is removed above, so this is the only thing that says the
         * panel below belongs to the row that was just pressed.
         */
        .add-machine-chevron {
          transition: transform 120ms cubic-bezier(0.23, 1, 0.32, 1);
        }

        [data-add-machine][open] .add-machine-chevron {
          transform: rotate(90deg);
        }

        [data-add-machine][open] [data-add-machine-summary] {
          color: ${COLORS.ink};
        }

        @media (prefers-reduced-motion: reduce) {
          .add-machine-chevron {
            transition: none;
          }
        }

        @keyframes menu-in {
          from {
            opacity: 0;
            transform: translateY(-4px) scale(0.98);
          }
          to {
            opacity: 1;
            transform: translateY(0) scale(1);
          }
        }

        /*
         * Every state a control or a message slot can show, stacked in one grid
         * cell. The cell is as large as the largest state from the first paint,
         * so a label turning into a longer one, or an error replacing the line
         * it stands in for, moves nothing around it. Only the state marked
         * data-on is seen; the others are hidden from the accessibility tree
         * as well as the eye, so a control is named by the label it shows.
         * Visibility trails the fade on the way out, so the leaving state is
         * still painted while it dissolves.
         */
        .swap {
          display: grid;
        }

        .swap-inline {
          display: inline-grid;
          justify-items: center;
        }

        .swap > *,
        .swap-inline > * {
          grid-area: 1 / 1;
          transition:
            opacity 120ms cubic-bezier(0.23, 1, 0.32, 1),
            transform 120ms cubic-bezier(0.23, 1, 0.32, 1),
            visibility 0s linear 120ms;
        }

        .swap-inline > * {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 7px;
        }

        .swap > [data-on],
        .swap-inline > [data-on] {
          transition:
            opacity 120ms cubic-bezier(0.23, 1, 0.32, 1),
            transform 120ms cubic-bezier(0.23, 1, 0.32, 1),
            visibility 0s;
        }

        .swap > :not([data-on]),
        .swap-inline > :not([data-on]) {
          opacity: 0;
          visibility: hidden;
        }

        /* A message rises into its slot by three pixels; a label only fades. */
        .swap > :not([data-on]) {
          transform: translateY(3px);
        }

        /*
         * A busy label's faces wait before they swap: work that lands inside
         * 400ms never shows its spinner, and a spinner that did show stays
         * 200ms after the work ends, so neither ever flashes. The delay is the
         * transition's own, so a quick round trip reverses before anything
         * changes; \`aria-busy\` on the control stays immediate.
         */
        .swap-inline.swap-busy[data-busy] > * {
          transition-delay: 400ms, 400ms, 520ms;
        }
        .swap-inline.swap-busy[data-busy] > [data-on] {
          transition-delay: 400ms, 400ms, 400ms;
        }
        .swap-inline.swap-busy:not([data-busy]) > * {
          transition-delay: 200ms, 200ms, 320ms;
        }
        .swap-inline.swap-busy:not([data-busy]) > [data-on] {
          transition-delay: 200ms, 200ms, 200ms;
        }

        /* The tick is drawn along its own stroke each time its state comes on. */
        .swap-inline > [data-on] .tick-draw path {
          stroke-dasharray: 1;
          animation: tick-draw 240ms cubic-bezier(0.23, 1, 0.32, 1) both;
        }

        @keyframes tick-draw {
          from {
            stroke-dashoffset: 1;
          }
          to {
            stroke-dashoffset: 0;
          }
        }

        /*
         * The one tooltip. Fixed and outside the flow, so showing it moves
         * nothing; placed by script against its trigger.
         */
        .tooltip {
          position: fixed;
          left: 0;
          top: 0;
          z-index: 10000;
          max-width: min(280px, calc(100vw - 16px));
          padding: 4px 8px;
          border: 1px solid ${COLORS.line2};
          border-radius: 6px;
          background: ${COLORS.raised};
          color: ${COLORS.ink};
          font-size: 11.5px;
          line-height: 1.4;
          box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
          pointer-events: none;
          opacity: 0;
          transition: opacity 100ms cubic-bezier(0.23, 1, 0.32, 1);
        }

        /* Open, it takes the pointer: someone may move onto it to read it
           (WCAG 1.4.13), and the script keeps it open while they do. */
        .tooltip[data-open] {
          opacity: 1;
          pointer-events: auto;
        }

        /* Opened on contact inside a warm group: there, not faded in. */
        .tooltip[data-instant] {
          transition: none;
        }

        /*
         * The selected tab's underline: one element carried between tabs, so a
         * switch is a single travel rather than one bar vanishing as another
         * appears. One pixel wide and scaled to the tab, so it moves on
         * transform alone.
         */
        .tabbar {
          box-shadow: inset 0 -1px 0 ${COLORS.line1};
          scrollbar-width: none;
        }
        .tabbar::-webkit-scrollbar {
          display: none;
        }

        .tab-ink {
          position: absolute;
          left: 0;
          bottom: 0;
          width: 1px;
          height: 2px;
          background: ${COLORS.ink};
          transform-origin: 0 50%;
          pointer-events: none;
        }

        /*
         * Forced colours replace backgrounds and drop box-shadows, which is how
         * the selected tab's ink and the cursor row are drawn: without these the
         * chosen tab and the keyboard's place in a list would both vanish.
         */
        @media (forced-colors: active) {
          .tab-ink {
            forced-color-adjust: none;
            background: Highlight;
          }
          .bg-cursor {
            outline: 2px solid Highlight !important;
            outline-offset: -2px;
          }
          .segment[aria-selected='true'],
          .segment[aria-pressed='true'] {
            forced-color-adjust: none;
            background: Highlight !important;
            color: HighlightText !important;
          }
        }

        /*
         * The keyboard's dictation key. Its glyph is a mask, so the key holds
         * no text that could change, and its state is the keyboard root's
         * data-voice attribute: while the terminal draws, an attribute is the
         * only change the keyboard may make (docs/performance.md).
         */
        [data-terminal-custom-keyboard] .merkur-keyboard__key[data-key-id='voice']::before {
          content: '';
          width: 18px;
          height: 18px;
          background: currentColor;
          mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round'%3E%3Crect x='9' y='3' width='6' height='11' rx='3'/%3E%3Cpath d='M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21'/%3E%3C/svg%3E")
            center / contain no-repeat;
        }
        [data-terminal-custom-keyboard][data-voice='opening'] .merkur-keyboard__key[data-key-id='voice'],
        [data-terminal-custom-keyboard][data-voice='transcribing'] .merkur-keyboard__key[data-key-id='voice'] {
          background: ${COLORS.accentsoft};
          color: ${COLORS.accentink};
        }
        [data-terminal-custom-keyboard][data-voice='listening'] .merkur-keyboard__key[data-key-id='voice'] {
          background: ${COLORS.accent};
          color: #fff;
        }

        /*
         * The first and last rows of a settings group draw their inset focus
         * ring inside the group's corner, not across it: the group's 10px
         * corner less its 1px edge.
         */
        .pref-row:first-child {
          border-top-left-radius: 9px;
          border-top-right-radius: 9px;
          corner-shape: superellipse(1.6);
        }
        .pref-row:last-child {
          border-bottom-left-radius: 9px;
          border-bottom-right-radius: 9px;
          corner-shape: superellipse(1.6);
        }

        /*
         * A skeleton holds its layout from the first frame but shows its bones
         * only 400ms in, so a list that answers at once never flashes them.
         * They fade in once and then hold still. The owner keeps them at least
         * 200ms once they have begun to appear. Hidden, not only clear, until
         * then, so the wait is not announced either. Under reduced motion the
         * delay stays and the fade goes.
         */
        .skeleton-late {
          animation: skeleton-late 120ms linear var(--skeleton-delay, 400ms) both;
        }
        @keyframes skeleton-late {
          from {
            opacity: 0;
            visibility: hidden;
          }
        }
        @media (prefers-reduced-motion: reduce) {
          .skeleton-late {
            animation-duration: 0s;
          }
        }

        /*
         * A skeleton's words, where it knows how long they will be: set in the
         * line's own type and drawn as bars, one per line they wrap to, so the
         * text that lands wraps exactly where the bones did.
         */
        .bone-text,
        .bone-text-sub {
          color: transparent;
          border-radius: 4px;
          -webkit-box-decoration-break: clone;
          box-decoration-break: clone;
          background-color: rgba(255, 255, 255, 0.09);
        }
        .bone-text-sub {
          background-color: rgba(255, 255, 255, 0.05);
        }
        /* A control's footprint: the control's own classes and label, filled flat. */
        .bone-control {
          background: rgba(255, 255, 255, 0.06) !important;
          border-color: transparent !important;
          box-shadow: none !important;
          pointer-events: none;
        }
        .bone-control,
        .bone-control * {
          color: transparent !important;
        }

        @media (prefers-reduced-motion: reduce) {
          .swap > *,
          .swap-inline > *,
          .swap > [data-on],
          .swap-inline > [data-on],
          .tooltip {
            transition: none;
          }

          .swap > :not([data-on]) {
            transform: none;
          }

          .swap-inline > [data-on] .tick-draw path {
            animation: none;
          }

          /* A busy label keeps its show delay and hold; only the fade goes. */
          .swap-inline.swap-busy > *,
          .swap-inline.swap-busy > [data-on] {
            transition-property: opacity, transform, visibility;
            transition-duration: 0s;
          }
        }

        /*
         * The one entrance and its reverse. Signing in carries the orb and
         * the wordmark from the middle of the sign-in card to their slots in
         * the machine list header as shared elements, through the View
         * Transitions API, signing out carries them back, and nothing else on
         * the way moves on its own. \`PhaseHost\` starts the transition; these
         * rules time it. The pair travels on the same curve
         * the route layers use and takes a little longer than the surfaces
         * cross-fade, so it is the last thing to settle. Under reduced motion
         * \`PhaseHost\` never starts one, and the rule below stops any that
         * some other caller might.
         */
        /*
         * While the pair is travelling, the machine list's contents stay out
         * of the frame: the rows, the eyebrow and the empty state would
         * otherwise be sitting there when the orb lands on top of them. The
         * layer wears \`shared-arrival\` until the transition's \`finished\`
         * promise settles (see \`PhaseHost\`), and the pane fades in when it
         * comes off. The header and the hint bar are the frame itself and stay.
         */
        #device-list .app-pane {
          transition: opacity 180ms ease;
        }
        .shared-arrival #device-list .app-pane {
          opacity: 0;
          transition: none;
        }
        /*
         * The same rule for the terminal's status card. Selecting a machine
         * pushes the terminal route one visual frame later and the terminal
         * layer cross-fades in over the list, so the "Connecting" card was on
         * screen while the list was still half there. The layer wears
         * \`view-arriving\` until its entrance has finished (see \`ViewLayer\`),
         * and only then does the card fade in: the screen first, then what it
         * has to say.
         */
        #terminal-status-overlay {
          transition: opacity 160ms ease;
        }
        .view-arriving #terminal-status-overlay {
          opacity: 0;
          transition: none;
        }
        @media (prefers-reduced-motion: reduce) {
          #device-list .app-pane,
          #terminal-status-overlay {
            transition: none;
          }
        }
        ::view-transition-group(orb),
        ::view-transition-group(wordmark) {
          animation-duration: 340ms;
          animation-timing-function: ${cssEase(TRAVEL_EASE)};
        }
        /*
         * Linear, not the UA's \`ease\`: the surfaces under the travelling
         * pair are a cross-dissolve, and \`ease\` puts half of it in the first
         * quarter of the time, which reads as a cut with a tail. This is the
         * same ramp \`PhaseHost\` uses where the API is missing, so the two
         * paths are one shape.
         */
        ::view-transition-old(root),
        ::view-transition-new(root) {
          animation-duration: 200ms;
          animation-timing-function: linear;
        }
        @media (prefers-reduced-motion: reduce) {
          ::view-transition-group(*),
          ::view-transition-old(*),
          ::view-transition-new(*) {
            animation: none;
          }
        }
      `,
    },
  ],
  shortcuts: {
    // The document never scrolls and never changes shape: every phase is a
    // fixed, full-viewport layer that owns its own scrolling, which is what
    // lets two of them overlap while one dissolves into the other.
    'app-body':
      'min-h-app bg-ground text-body font-sans text-[14px] frame:text-[16px] overflow-hidden overscroll-none',
    // The app is one 460px column, centred, whatever the window is. Everything
    // that is not the terminal lives inside it.
    /*
     * The app is one 460px column, centred, whatever the window is. Below that
     * width it fills the window; above it, it becomes a window of its own —
     * a bordered, rounded, shadowed card on the page ground, exactly as the
     * screens are drawn. Without that edge a desktop browser shows a phone
     * layout floating in a dark field with nothing to say where the app stops.
     *
     * The chrome lives IN the shortcut. It was a custom rule of the same name
     * carrying `@media (min-width: 461px)`, which never applied: a shortcut and
     * a rule cannot share a name — the shortcut resolves first and the rule is
     * never consulted, silently.
     */
    'app-frame':
      'flex flex-col h-app max-w-[460px] mx-auto overflow-hidden bg-ground frame:(my-6 h-[calc(100dvh-48px)] slab)',
    'app-pane': 'flex-1 min-h-0 overflow-y-auto overscroll-contain',
    /*
     * The terminal is the one screen that is not the 460px column: it is the
     * whole viewport, and it owns the header, the grid and the keyboard as a
     * column. Without it the section has no height at all, `#terminal-viewport`
     * (`flex-1 min-h-0`) has no flex parent to grow into and collapses, and the
     * status overlay's `inset-0` box collapses with it — which draws the whole
     * screen black with the connecting card pinned to the top edge. On touch,
     * while the native keyboard is up, the height is overridden inline from
     * `visualViewport`, because the keyboard changes the viewport without
     * changing `100dvh`.
     */
    'terminal-shell': 'flex flex-col h-app w-app overflow-hidden bg-ground',

    // A row that runs a command. Rows are navigation, so anything destructive
    // leaves this vocabulary and becomes a formed button instead. Its corner is
    // the menu's 10px less the menu's 4px inset and 1px edge, so the two stay
    // concentric.
    'btn-menuitem':
      'flex w-full items-center justify-between gap-3 rounded-[5px] corner-smooth border-none bg-transparent px-[9px] py-[6px] text-left text-[12.5px] frame:text-[14px] text-body cursor-pointer select-none transition-[background-color,color] duration-tint hover:(bg-lifted text-ink) focus-visible:(bg-lifted text-ink) motion-reduce:transition-none focusable-inset',
    // The connecting card's title: the same serif, sized for a card that has to
    // hold one word ("Connecting", "Reconnecting") over a line of detail.
    'card-title':
      'font-display font-normal text-[22px] frame:text-[24px] leading-[1.1] tracking-[-0.015em] text-ink',

    // The bottom edge of a screen: what the keys do here, and the one
    // disclosure that opens over it.
    hintbar:
      'flex flex-wrap items-center gap-x-[15px] gap-y-1 px-3 py-[7px] border-t border-solid border-line1 bg-sunken',
    hint: 'inline-flex items-center gap-[5px] text-[11px] frame:text-[13px] text-meta',

    dialog: 'flex flex-col gap-[14px]',

    /**
     * A machine row. The cursor is DOM focus and the tint is how it shows, so
     * the highlight lands on the wrapper — it has to cover the actions button
     * as well, which is part of the same row. Instant, both ways: a cursor that
     * fades in reads as lag.
     */
    'device-row': 'relative flex items-center rounded-sm text-left select-none tap-transparent',
    'row-name':
      'block text-[14px] frame:text-[16px] font-medium text-ink tracking-[-0.012em] truncate',
    'row-meta':
      'block font-mono text-[11px] frame:text-[14px] text-meta tracking-[-0.01em] truncate',
    'row-num':
      'font-mono text-[12.5px] frame:text-[14px] tabular-nums text-meta text-right whitespace-nowrap',

    // Settings. A section is a heading over a group, and a group is one surface:
    // the step from the ground to the panel says where it ends, so its edge is
    // the faintest line there is and nothing on it is lit. On a sheet, which is
    // itself a panel, a group is the step above (`--group`, set by `Sheet`).
    // The rows inside are separated by the shared pseudo-element rule, never by
    // their own borders.
    'pref-section': 'flex shrink-0 flex-col gap-2',
    // Sentence case in the reading face: a settings screen is read, not scanned
    // for codes, and capitals above every group shout over the rows they name.
    'pref-heading':
      'm-0 px-[2px] text-[13px] frame:text-[14px] font-medium leading-5 tracking-[-0.006em] text-body',
    'pref-group':
      'shrink-0 overflow-hidden rounded-md corner-smooth border border-solid border-line1 bg-[var(--group,var(--panel))]',
    'pref-row':
      'relative flex w-full items-center gap-3 px-[14px] py-[11px] min-h-[50px] text-left bg-transparent border-none tap-transparent',
    // What a row discloses under itself: the fields of a password change, the
    // terms a transfer is started on.
    'pref-form': 'relative flex flex-col gap-3 px-[14px] pb-[14px] pt-[13px]',
    // A row that is itself the control, opening what it names: tinted under the
    // pointer, ringed inside the group's edge under the keyboard.
    'pref-press':
      'cursor-pointer select-none transition-[background-color] duration-tint hover:bg-line1 active:bg-line2 motion-reduce:transition-none focusable-inset',
    'pref-name':
      'block text-[14px] frame:text-[16px] font-medium leading-[1.4] text-ink tracking-[-0.01em]',
    // The line under a name. `pref-caption` is its type with no display, for a
    // `.swap` slot, which is a grid.
    'pref-caption': 'text-[12px] frame:text-[14px] leading-[1.45] text-meta mt-[2px]',
    'pref-sub': 'block pref-caption',
    // A row's answer, at the end of its line: what is chosen, or how many.
    'pref-value':
      'min-w-0 text-right text-[13px] frame:text-[15px] leading-[1.4] tabular-nums text-meta',
    // What a payment, a transfer or a deletion does, which has to be read before
    // it is agreed to: body copy, not a caption. It sets no display, so it can
    // dress a `.swap` slot, which is a grid.
    'pref-terms': 'text-[13px] frame:text-[14px] leading-[1.5] text-body text-pretty',

    // One choice of a few, side by side: a sunken track, and the chosen segment
    // lifted out of it onto its own 3:1 edge, which a fill alone does not reach.
    // The track has no such edge: two outlines around one choice compete.
    segments: 'grid gap-[3px] rounded-md bg-sunken p-[3px] shadow-[inset_0_0_0_1px_var(--line1)]',
    segment:
      'focusable cursor-pointer rounded-[7px] border border-solid border-transparent bg-transparent py-[7px] text-[13px] font-medium leading-5 text-body tap-transparent transition-[background-color,border-color,color] duration-tint hover:text-ink [&[aria-selected=true]]:(border-edge bg-lifted text-ink) [&[aria-pressed=true]]:(border-edge bg-lifted text-ink) [&[aria-disabled=true]:not([aria-busy=true])]:cursor-default [@media(pointer:coarse)]:min-h-11 motion-reduce:transition-none',

    // A plate drawn in steel (`components/steel.ts`): the plan card, the plan
    // tiles and the box rack. The canvas is laid under the plate's content; the
    // material's base colour is the plate until the first frame lands, and
    // wherever WebGL2 is not available. Text on steel is white at two weights
    // of alpha, the dim one still 4.5:1 on the lightest material.
    steel: 'relative isolate shadow-[0_18px_40px_-18px_rgba(0,0,0,0.85),0_2px_6px_rgba(0,0,0,0.5)]',
    'steel-canvas':
      'pointer-events-none absolute inset-0 -z-1 block h-full w-full rounded-[inherit]',
    'steel-graphite': 'bg-[#121216]',
    'steel-titanium': 'bg-[#2a292c]',
    'steel-violet': 'bg-[#211546]',
    'steel-ink': 'text-white [text-shadow:0_1px_0_rgba(0,0,0,0.35)]',
    'steel-meta': 'text-[rgba(248,248,252,0.74)]',

    // The settings tab bar. The chosen tab takes an ink line; nothing else
    // moves, because a tab that grows or fills reads as a button. Ink, not the
    // accent: selection is white on black everywhere in the app, and the
    // accent is kept for the one action on a screen and the live dot.
    // On a phone the tabs are wider than the screen, so the bar scrolls along
    // its own axis. Scrolling clips both axes, so the rule under the tabs is an
    // inset shadow the ink is painted over, not a border it would fall outside.
    tabbar:
      'relative flex shrink-0 gap-[2px] px-2 overflow-x-auto overflow-y-hidden overscroll-x-contain',
    tab: 'relative shrink-0 whitespace-nowrap px-[10px] pt-[11px] pb-[10px] bg-transparent border-none text-[13px] frame:text-[15px] font-medium tracking-[-0.008em] text-meta cursor-pointer select-none tap-transparent transition-[color] duration-tint hover:text-body motion-reduce:transition-none focusable',
    'tab-on': 'text-ink',
  },
  rules: [
    // The shared elements of the sign-in entrance and the sign-out exit; see
    // the view-transition rules in the preflight. Exactly one element may
    // carry each at a time.
    ['vt-orb', { 'view-transition-name': 'orb' }],
    ['vt-wordmark', { 'view-transition-name': 'wordmark' }],
    // The cursor row's interior. A gradient rather than a flat tint, so the
    // fill has a lit top edge of its own under the ring.
    [
      'bg-cursor',
      {
        background: 'linear-gradient(180deg, rgba(127,90,240,0.26), rgba(127,90,240,0.15))',
      },
    ],
  ],
  safelist: ['app-body'],
});
