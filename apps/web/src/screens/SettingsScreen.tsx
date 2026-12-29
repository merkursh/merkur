import { OUT_EASE } from '@merkur/quicksilver/motion';
import { type Device, merkurVersion } from '@merkur/shared';
import type { BillingRefund } from '@merkur/shared/api-schema';
import { animate } from 'motion';
import {
  type Component,
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  onSettled,
  Switch,
  untrack,
} from 'solid-js';
import type { BillingSource } from '../app/billing';
import type { BoxSnapshotsSource } from '../app/box-snapshots';
import type { BrowserSessionsSource } from '../app/browser-sessions';
import type { ConnectionsSource } from '../app/connections';
import type { TelemetryConsentState } from '../app/createAppController';
import type { BoxesSheet, SettingsTab, SnapshotStart } from '../app/navigation';
import type { SecretProfilesSource } from '../app/secret-profiles';
import { createKeybinds } from '../hooks/createKeybinds';
import { ariaBool } from '../lib/aria';
import { focusableWithin } from '../lib/focus-trap';
import { stepIndex } from '../lib/keybinds';
import { motionDuration, prefersReducedMotion } from '../lib/motion';
import { rovingFocus } from '../lib/roving-focus';
import type { TelemetryWorkerStats } from '../telemetry-worker-protocol';
import type { TerminalAppearance } from '../terminal/appearance';
import type { TerminalNotificationState } from '../terminal/notifications';
import type { TerminalThemeId } from '../terminal/themes';
import {
  loadVirtualKeyboardPreferences,
  observeVirtualKeyboardPreferences,
  saveVirtualKeyboardPreferences,
  type VirtualKeyboardPreferences,
} from '../terminal/virtual-keyboard';
import AccountSettings from './AccountSettings';
import BillingSettings from './BillingSettings';
import BoxesSettings from './BoxesSettings';
import { type Box, isBox } from './box-rack';
import KeyboardPreferencesEditor from './KeyboardPreferencesEditor';
import SessionSettings from './SessionSettings';
import TerminalSettings from './TerminalSettings';

const TAB_LABEL: Record<SettingsTab, string> = {
  terminal: 'Terminal',
  keyboard: 'Keyboard',
  sessions: 'Sessions',
  boxes: 'Boxes',
  billing: 'Billing',
  account: 'Account',
};

/** A link in the smallest print: its line says it is one, and only the pointer brings it forward. */
const FOOTER_LINK =
  'rounded-xs text-meta underline decoration-line3 underline-offset-[3px] transition-[color] duration-tint hover:text-ink motion-reduce:transition-none focusable';

interface Props {
  readonly browserPresence: readonly string[] | null;
  readonly browserSessions: BrowserSessionsSource;
  readonly boxSnapshots: BoxSnapshotsSource;
  readonly connections: ConnectionsSource;
  readonly secretProfiles: SecretProfilesSource;
  readonly billing: BillingSource;
  /** The account's machines, live: Billing and Boxes draw the boxes from it. */
  readonly devices: readonly Device[];
  /** The machine this browser is connecting to, if any. */
  readonly connectingDeviceId: string | null;
  /** The machine this browser is removing, if any. */
  readonly removingDeviceId: string | null;
  /** A sheet asked of the Boxes tab, until it has opened it. */
  readonly boxesSheet: BoxesSheet | null;
  onBoxesSheetHandled(): void;
  onConnectDevice(device: Device): void;
  onStartDevice(deviceId: string): Promise<boolean>;
  onRemoveDevice(device: Device): Promise<void>;
  onOpenCreateBox(): void;
  onOpenCreateBoxFrom(snapshot: SnapshotStart): void;
  /** Whether this screen's route is the one on show, so its keys are live. */
  readonly keysActive: boolean;
  readonly tab: SettingsTab;
  /** The tabs this account has, in bar order. */
  readonly tabs: readonly SettingsTab[];
  readonly telemetryConsent: TelemetryConsentState;
  readonly telemetryChoicePending: boolean | null;
  readonly telemetryChoiceFailed: boolean;
  readonly telemetryStats: TelemetryWorkerStats | null;
  readonly terminalAppearance: TerminalAppearance;
  readonly terminalNotificationState: TerminalNotificationState;
  readonly username: string | null;
  onBack(): void;
  onLogout(): Promise<void>;
  readonly deletionCancelled: boolean;
  onDeleteAccount(password: string, signal: AbortSignal): Promise<number>;
  onChangePassword(
    currentPassword: string,
    newPassword: string,
    signal: AbortSignal,
  ): Promise<void>;
  onTabChange(tab: SettingsTab): void;
  onRefundRequested(refund: BillingRefund): void;
  onTelemetryChoice(enabled: boolean): void;
  onTerminalFontSizeChange(fontSize: number): void;
  onTerminalNotificationsDisable(): Promise<void>;
  onTerminalNotificationsEnable(): Promise<void>;
  onTerminalThemeChange(themeId: TerminalThemeId): void;
}

/**
 * One settings screen, a bar of tabs, one way back.
 *
 * Terminal and Keyboard used to be one long page and Sessions a second screen
 * entirely, so comparing two settings meant leaving one screen and entering
 * another. The tab bar puts every setting one press from every other, and the
 * chosen tab takes the ink line and nothing else — a tab that filled or grew
 * would read as a button rather than as where you are.
 */
const SettingsScreen: Component<Props> = (props) => {
  let sectionEl!: HTMLElement;
  let panelEl!: HTMLDivElement;
  const boxes = createMemo(() => props.devices.filter(isBox));
  const [keyboardPreferences, setKeyboardPreferences] = createSignal(
    loadVirtualKeyboardPreferences(),
  );
  onSettled(() => observeVirtualKeyboardPreferences(setKeyboardPreferences));

  function updateKeyboardPreferences(preferences: VirtualKeyboardPreferences): void {
    setKeyboardPreferences(preferences);
    saveVirtualKeyboardPreferences(preferences);
  }

  /**
   * `j`/`k` walk every control in the open tab, in document order. The old
   * screen collapsed a row of choices into one stop and gave `h`/`l` to
   * stepping through it, but the tabs need `h`/`l` more: a theme is chosen once
   * and the tab is switched constantly.
   *
   * Scoped to the panel, so neither the tab bar nor the way back is a stop.
   * A cursor that can wander onto the control that replaces everything under it
   * is not a cursor through the settings; `l` switches tabs and Escape leaves.
   */
  function moveSetting(delta: 1 | -1): void {
    const stops = focusableWithin(panelEl);
    const active = document.activeElement;
    const current = active instanceof HTMLElement ? stops.indexOf(active) : -1;
    const nextIndex = stepIndex(stops.length, current, delta);
    if (nextIndex === null) return;
    stops[nextIndex]?.focus();
  }

  function stepTab(delta: 1 | -1): void {
    const index = props.tabs.indexOf(props.tab);
    const nextIndex = stepIndex(props.tabs.length, index, delta);
    const next = nextIndex === null ? undefined : props.tabs[nextIndex];
    if (next !== undefined) props.onTabChange(next);
  }

  createKeybinds({
    title: 'Settings',
    active: () => props.keysActive,
    bindings: [
      { keys: 'j', label: 'Next setting', keyOnly: true, run: () => moveSetting(1) },
      { keys: 'k', label: 'Previous setting', keyOnly: true, run: () => moveSetting(-1) },
      { keys: 'l', label: 'Next tab', keyOnly: true, run: () => stepTab(1) },
      { keys: 'h', label: 'Previous tab', keyOnly: true, run: () => stepTab(-1) },
      // A digit is its tab's place in the bar.
      ...untrack(() => props.tabs).map((tab, index) => ({
        keys: String(index + 1),
        label: `${TAB_LABEL[tab]} tab`,
        keyOnly: true,
        run: () => props.onTabChange(tab),
      })),
      { keys: 'q', label: 'Back to machines', run: () => props.onBack() },
      { keys: 'Escape', label: 'Back to machines', keyOnly: true, run: () => props.onBack() },
    ],
  });

  onSettled(() => {
    const motion = animate(
      sectionEl,
      { opacity: [0, 1], transform: ['translateX(16px)', 'translateX(0px)'] },
      { duration: motionDuration(0.16), ease: OUT_EASE },
    );
    return () => motion.stop();
  });

  /**
   * A tab switch cuts to the new panel. Tabs are switched constantly, by `h`,
   * `l`, the digits and the arrows, and a panel that travelled in on every
   * switch would be motion on the most frequent path on the screen.
   *
   * The scroller goes back to the top: a tab arriving already scrolled to
   * wherever the last one was left reads as a jump.
   */
  createEffect(
    () => props.tab,
    () => {
      panelEl.scrollTop = 0;
    },
    { defer: true },
  );

  /**
   * The ink line is one element carried from tab to tab, so a switch never
   * shows one line vanishing as another appears. It runs under the label, 8px
   * in from each edge of the tab, and follows the tabs when their widths
   * change (a webfont landing, the frame breakpoint) without animating that.
   *
   * A click glides it over a tint's length, so the eye follows the pointer's
   * choice; a key (`h`, `l`, a digit, an arrow) moves it at once, because a
   * keyboard switches tabs in quick runs and the line has to keep up.
   */
  let tabbarEl!: HTMLDivElement;
  let inkEl!: HTMLSpanElement;
  let inkMotion: ReturnType<typeof animate> | null = null;
  /** Set by a pointer's click on another tab; read and cleared by the switch it causes. */
  let pointerSwitch = false;
  function placeInk(glide: boolean): void {
    const tab = tabbarEl.querySelector<HTMLElement>(`[data-settings-tab="${props.tab}"]`);
    if (tab === null) return;
    revealTab(tab, glide);
    const target = { x: tab.offsetLeft + 8, scaleX: Math.max(0, tab.offsetWidth - 16) };
    inkMotion?.stop();
    inkMotion = animate(
      inkEl,
      target,
      glide ? { duration: motionDuration(0.12), ease: OUT_EASE } : { duration: 0 },
    );
  }
  /**
   * On a phone the tabs are wider than the screen and the bar scrolls under a
   * finger. The chosen tab is brought fully into view, with its neighbour's
   * edge showing past it, so `h`, `l` and the arrows never select a tab the
   * reader cannot see and the bar always shows that it goes on.
   */
  function revealTab(tab: HTMLElement, glide: boolean): void {
    const peek = 28;
    const start = tab.offsetLeft - peek;
    const end = tab.offsetLeft + tab.offsetWidth + peek - tabbarEl.clientWidth;
    const left = Math.min(Math.max(tabbarEl.scrollLeft, end), start);
    if (left === tabbarEl.scrollLeft) return;
    tabbarEl.scrollTo({ left, behavior: glide && !prefersReducedMotion() ? 'smooth' : 'instant' });
  }
  createEffect(
    () => props.tab,
    () => {
      placeInk(pointerSwitch);
      pointerSwitch = false;
    },
  );

  // The tab bar is one Tab stop; the arrows, Home and End move along it and
  // select as they go, as the tab pattern does. Made here, in the component
  // body, because it registers its own cleanup.
  const tabbarRoving = rovingFocus({
    axis: 'horizontal',
    onMove(item) {
      const tab = props.tabs.find((candidate) => candidate === item.dataset.settingsTab);
      if (tab !== undefined) props.onTabChange(tab);
    },
  });
  onSettled(() => {
    const observer = new ResizeObserver(() => placeInk(false));
    for (const tab of tabbarEl.querySelectorAll('[data-settings-tab]')) observer.observe(tab);
    return () => {
      observer.disconnect();
      inkMotion?.stop();
    };
  });

  return (
    <section ref={sectionEl} id="settings" class="app-frame lg:max-w-[560px]">
      {/* The title and the tabs are one bar: the only rule is the one the
          tabs sit on. */}
      <header class="flex h-[52px] shrink-0 items-center gap-2 px-3">
        <button
          type="button"
          onClick={props.onBack}
          aria-label="Back to machines"
          class="btn-icon h-[30px] w-[30px] border-transparent"
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            class="h-[14px] w-[14px]"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M10 3 5 8l5 5" />
          </svg>
        </button>
        <h1 class="min-w-0 flex-1 text-center text-[15px] font-semibold tracking-[-0.014em] text-ink frame:text-[17px]">
          Settings
        </h1>
        {/* The back button's footprint, so the title is centred on the screen
            rather than on what is left of it. */}
        <span class="w-[30px] shrink-0" />
      </header>

      {/* ui-allow composite: `tabbarRoving` is `rovingFocus` built in the
          component body, where it may register its cleanup, and applied here. */}
      <div
        ref={(element) => {
          tabbarEl = element;
          tabbarRoving(element);
        }}
        class="tabbar"
        role="tablist"
        aria-label="Settings sections"
      >
        <For each={props.tabs}>
          {(tab) => (
            <button
              type="button"
              role="tab"
              data-settings-tab={tab}
              id={`settings-tab-${tab}`}
              aria-selected={ariaBool(props.tab === tab)}
              aria-controls="settings-panel"
              onClick={(event) => {
                // `detail` is 0 for a click synthesised by Enter or Space.
                pointerSwitch = event.detail > 0 && tab !== props.tab;
                props.onTabChange(tab);
              }}
              class={['tab', { 'tab-on': props.tab === tab }]}
            >
              {TAB_LABEL[tab]}
            </button>
          )}
        </For>
        <span ref={inkEl} class="tab-ink" aria-hidden="true" />
      </div>

      <div
        ref={panelEl}
        id="settings-panel"
        role="tabpanel"
        aria-labelledby={`settings-tab-${props.tab}`}
        class="app-pane flex flex-col gap-7 px-4 pb-4 pt-5"
      >
        <Switch>
          <Match when={props.tab === 'terminal'}>
            <TerminalSettings
              terminalAppearance={props.terminalAppearance}
              terminalNotificationState={props.terminalNotificationState}
              onTerminalFontSizeChange={props.onTerminalFontSizeChange}
              onTerminalNotificationsDisable={props.onTerminalNotificationsDisable}
              onTerminalNotificationsEnable={props.onTerminalNotificationsEnable}
              onTerminalThemeChange={props.onTerminalThemeChange}
            />
          </Match>

          <Match when={props.tab === 'keyboard'}>
            <KeyboardPreferencesEditor
              preferences={keyboardPreferences()}
              onChange={updateKeyboardPreferences}
            />
          </Match>

          <Match when={props.tab === 'sessions'}>
            <SessionSettings
              activeDelegationIds={props.browserPresence}
              keysActive={props.keysActive}
              source={props.browserSessions}
            />
          </Match>

          <Match when={props.tab === 'boxes'}>
            <BoxesSettings
              billing={props.billing}
              snapshots={props.boxSnapshots}
              secrets={props.secretProfiles}
              connections={props.connections}
              boxes={boxes()}
              connectingId={props.connectingDeviceId}
              removingId={props.removingDeviceId}
              requested={props.boxesSheet}
              onRequestHandled={props.onBoxesSheetHandled}
              onOpenBilling={() => props.onTabChange('billing')}
              onCreateBox={props.onOpenCreateBox}
              onCreateBoxFrom={props.onOpenCreateBoxFrom}
              onConnect={(box: Box) => props.onConnectDevice(box)}
              onStart={props.onStartDevice}
              onRemove={(box: Box) => props.onRemoveDevice(box)}
            />
          </Match>

          <Match when={props.tab === 'billing'}>
            <BillingSettings
              source={props.billing}
              boxes={boxes()}
              onOpenBoxes={() => props.onTabChange('boxes')}
              onOpenAccount={() => props.onTabChange('account')}
              onRefundRequested={props.onRefundRequested}
            />
          </Match>

          <Match when={props.tab === 'account'}>
            <AccountSettings
              telemetryConsent={props.telemetryConsent}
              telemetryChoicePending={props.telemetryChoicePending}
              telemetryChoiceFailed={props.telemetryChoiceFailed}
              telemetryStats={props.telemetryStats}
              username={props.username}
              onLogout={props.onLogout}
              onChangePassword={props.onChangePassword}
              deletionCancelled={props.deletionCancelled}
              onDeleteAccount={props.onDeleteAccount}
              onTelemetryChoice={props.onTelemetryChoice}
              boxSnapshots={props.boxSnapshots}
              secretProfiles={props.secretProfiles}
            />
          </Match>
        </Switch>

        {/* AGPL section 13: a user interacting with this build over a network is
            owed an offer of its corresponding source, so the offer sits on every
            settings tab rather than behind one of them. It rests on the bottom
            edge of a tab shorter than the screen, and follows a longer one. */}
        <p class="m-0 mt-auto flex shrink-0 flex-wrap gap-x-4 px-[2px] text-[11.5px] leading-[1.55] text-meta frame:text-[12.5px]">
          <span class="mr-auto">Merkur {merkurVersion()}</span>
          <a
            class={FOOTER_LINK}
            href="https://github.com/merkursh/merkur"
            rel="noreferrer"
            target="_blank"
          >
            Source code
          </a>
          <a
            class={FOOTER_LINK}
            href="https://www.gnu.org/licenses/agpl-3.0.html"
            rel="noreferrer"
            target="_blank"
          >
            GNU AGPL v3
          </a>
        </p>
      </div>
    </section>
  );
};

export default SettingsScreen;
