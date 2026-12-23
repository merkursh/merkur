import { type Component, createEffect, createSignal, type Element, Show } from 'solid-js';

import { shellCommands } from './app/commands';
import { createAppController } from './app/createAppController';
import { type AppPhase, SETTINGS_TABS } from './app/navigation';
import ClipboardToast from './components/ClipboardToast';
import NoticeRail from './components/NoticeRail';
import OpenUrlToast from './components/OpenUrlToast';
import OverlayHost from './components/OverlayHost';
import PhaseHost from './components/PhaseHost';
import SwUpdateBanner from './components/SwUpdateBanner';
import TerminalHost from './components/TerminalHost';
import ViewLayer from './components/ViewLayer';
import { createKeybinds, suspendKeybinds } from './hooks/createKeybinds';
import AuthScreen from './screens/AuthScreen';
import DeviceList from './screens/DeviceList';
import PasswordResetScreen from './screens/PasswordResetScreen';
import SettingsScreen from './screens/SettingsScreen';
import SplashScreen from './screens/SplashScreen';

const App: Component = () => {
  const controller = createAppController();

  // An open dialog owns the keyboard outright. Held here for the whole stack
  // rather than as a clause in every screen's `active()`: the screens must not
  // have to agree about a fact that belongs to the app.
  createEffect(
    () => controller.overlays().length > 0,
    (open) => (open ? suspendKeybinds() : undefined),
  );

  // Reachable from every route, the terminal included. The *right* ⌘ only, so
  // left ⌘ combinations still reach the browser, the OS, and the terminal's own
  // Alt mapping untouched.
  createKeybinds({
    title: 'Anywhere',
    active: controller.isShell,
    bindings: [
      {
        // Not offered inside the palette itself, where it would be an entry
        // that reopens the thing already open.
        keys: 'rcmd+k',
        label: 'Search machines and actions',
        keyOnly: true,
        run: () => controller.onOpenCommandPalette(),
      },
    ],
  });

  createKeybinds({
    title: 'Terminal',
    active: controller.isTerminal,
    bindings: [
      {
        keys: 'rcmd+f',
        label: 'Fit terminal to this window',
        run: () => controller.session()?.takeGeometryControl(),
      },
    ],
  });

  // Everything else stays out of the terminal, where an unmodified key is a
  // keystroke the shell is waiting for.
  createKeybinds({
    title: 'Go to',
    active: () => controller.isShell() && !controller.isTerminal(),
    bindings: [
      { keys: 'g d', label: 'Machines', run: () => controller.onGoToDevices() },
      { keys: 'g s', label: 'Settings', run: () => controller.onOpenSettings('terminal') },
      { keys: '?', label: 'Keyboard shortcuts', run: () => controller.onOpenKeyboardHelp() },
    ],
  });

  // Each kind of notice takes the next place in the rail when it appears, and
  // keeps it while it stays: the toast's later requests replace it in place.
  let noticesShown = 0;
  const [bannerOrder, setBannerOrder] = createSignal(0);
  const [toastOrder, setToastOrder] = createSignal(0);
  createEffect(
    () => controller.swUpdate() !== 'none',
    (shown) => {
      if (!shown) return;
      noticesShown += 1;
      setBannerOrder(noticesShown);
    },
  );
  createEffect(
    () => controller.openUrlRequests().length > 0,
    (shown) => {
      if (!shown) return;
      noticesShown += 1;
      setToastOrder(noticesShown);
    },
  );
  const [clipboardOrder, setClipboardOrder] = createSignal(0);
  createEffect(
    () => controller.clipboardRequest() !== null,
    (shown) => {
      if (!shown) return;
      noticesShown += 1;
      setClipboardOrder(noticesShown);
    },
  );

  const renderPhase = (phase: AppPhase): Element => {
    switch (phase) {
      case 'bootstrapping':
        return <SplashScreen />;
      case 'auth':
        // Two pages share the phase: sign-in, and the password reset it links
        // to. Each is a whole card, mounted only while it is the one showing.
        return (
          <Show
            when={controller.authReset()}
            fallback={
              <AuthScreen
                pending={controller.authPending()}
                resending={controller.authResending()}
                feedback={controller.authFeedback()}
                identity={controller.authIdentity()}
                codeAddress={controller.authCodeAddress()}
                missing={controller.browserMissing()}
                onShown={controller.loadAuthPolicy}
                onSubmit={controller.onAuthSubmit}
                onCodeSubmit={controller.onAuthCodeSubmit}
                onCodeResend={controller.onAuthCodeResend}
                onCodeCancel={controller.onAuthCodeCancel}
                onResetOpen={controller.onAuthResetOpen}
              />
            }
          >
            {(reset) => (
              <PasswordResetScreen
                pending={controller.authPending()}
                resending={controller.authResending()}
                feedback={controller.authFeedback()}
                reset={reset()}
                onStart={controller.onAuthResetStart}
                onCodeSubmit={controller.onAuthResetCodeSubmit}
                onCodeResend={controller.onAuthResetCodeResend}
                onConfirm={controller.onAuthResetConfirm}
                onCancel={controller.onAuthResetCancel}
              />
            )}
          </Show>
        );
      case 'shell':
        return (
          <main id="app-shell" class="relative h-full w-full overflow-hidden">
            <ViewLayer active={controller.isDeviceList()} depth="base">
              <DeviceList
                connecting={controller.isConnecting()}
                error={controller.deviceError()}
                devices={controller.devices()}
                keysActive={controller.isDeviceList()}
                listStatus={controller.deviceListStatus()}
                linkCommand={controller.linkCommand()}
                machineUsage={controller.machineUsage()}
                linkCommandStatus={controller.linkCommandStatus()}
                operation={controller.deviceOperation()}
                selectedDeviceId={controller.selectedDeviceId()}
                serverRelease={controller.serverRelease()}
                onSelect={controller.onDeviceSelected}
                onLogout={controller.onLogout}
                onOpenCreateBox={controller.onOpenCreateBox}
                onOpenRename={controller.onOpenRename}
                onRemoveDevice={controller.onDeviceRemove}
                onOpenLinkApproval={controller.onOpenLinkApproval}
                onStartDevice={controller.onStartDevice}
                onOpenSettings={() => controller.onOpenSettings('terminal')}
                onRefreshLink={controller.onRefreshLink}
              />
            </ViewLayer>

            <ViewLayer active={controller.isSettings()} depth="raised">
              <SettingsScreen
                browserPresence={controller.browserPresence()}
                browserSessions={controller.browserSessions}
                boxSnapshots={controller.boxSnapshots}
                connections={controller.connections}
                secretProfiles={controller.secretProfiles}
                billing={controller.billing}
                devices={controller.devices()}
                connectingDeviceId={
                  controller.isConnecting() ? controller.selectedDeviceId() : null
                }
                removingDeviceId={
                  controller.deviceOperation()?.kind === 'remove'
                    ? (controller.deviceOperation()?.deviceId ?? null)
                    : null
                }
                boxesSheet={controller.boxesSheet()}
                onBoxesSheetHandled={controller.onBoxesSheetHandled}
                onConnectDevice={(device) => void controller.onDeviceSelected(device)}
                onStartDevice={controller.onStartDevice}
                onRemoveDevice={controller.onDeviceRemove}
                onOpenCreateBox={controller.onOpenCreateBox}
                onOpenCreateBoxFrom={controller.onOpenCreateBoxFrom}
                onRefundRequested={controller.onRefundRequested}
                keysActive={controller.isSettings()}
                tab={controller.settingsTab()}
                tabs={SETTINGS_TABS}
                telemetryConsent={controller.telemetryConsent()}
                telemetryChoicePending={controller.telemetryChoicePending()}
                telemetryChoiceFailed={controller.telemetryChoiceFailed()}
                telemetryStats={controller.telemetryStats()}
                terminalAppearance={controller.terminalAppearance()}
                terminalNotificationState={controller.terminalNotificationState()}
                username={controller.username()}
                onBack={controller.onSettingsBack}
                onChangePassword={controller.onChangePassword}
                deletionCancelled={controller.deletionCancelled()}
                onDeleteAccount={controller.onDeleteAccount}
                onLogout={controller.onLogout}
                onTabChange={controller.onSettingsTabChange}
                onTelemetryChoice={controller.onTelemetryChoice}
                onTerminalFontFamilyChange={controller.onTerminalFontFamilyChange}
                onTerminalFontSizeChange={controller.onTerminalFontSizeChange}
                onTerminalNotificationsDisable={controller.onTerminalNotificationsDisable}
                onTerminalNotificationsEnable={controller.onTerminalNotificationsEnable}
                onTerminalThemeChange={controller.onTerminalThemeChange}
              />
            </ViewLayer>

            {/* The terminal is the one route whose contents come and go, so it
                owns a host rather than a bare layer: the panel must survive its
                own exit long enough to be animated out, and must not be able to
                reach the controller once it has. */}
            <TerminalHost
              active={controller.isTerminal()}
              rings={controller.terminalRings()}
              deviceName={controller.selectedDeviceName()}
              status={controller.terminalStatus()}
              statusMode={controller.terminalStatusMode()}
              retryOffered={controller.terminalRetryOffered()}
              stage={controller.terminalStage()}
              diagnostics={controller.terminalDiagnostics()}
              terminalAppearance={controller.terminalAppearance()}
              session={controller.session}
              focusMode={controller.terminalFocusMode()}
              onToggleFocusMode={controller.onToggleTerminalFocusMode}
              onBack={controller.onBack}
              onRetry={controller.onTerminalRetry}
              onDisplayFrameReceived={controller.onDisplayFrameReceived}
              onDisplayFrameApplied={controller.onDisplayFrameApplied}
              onFirstDisplayGpuComplete={controller.onFirstDisplayGpuComplete}
              onWorkerReady={controller.onWorkerReady}
              onWorkerClose={controller.onWorkerClose}
              onWorkerDiagnostics={controller.onWorkerDiagnostics}
              onWorkerFatal={controller.onWorkerFatal}
              onRegisterTerminalPanel={controller.onRegisterTerminalPanel}
              onTerminalResize={controller.onTerminalResize}
            />
          </main>
        );
    }
  };

  return (
    <>
      <PhaseHost phase={controller.phase()} onDeparted={controller.onPhaseDeparted}>
        {renderPhase}
      </PhaseHost>

      {/* Mounted outside every phase and view layer: an overlay belongs to the
          app, not to the screen that happened to open it, and its lifetime must
          not be tied to that screen staying mounted. */}
      <OverlayHost
        billing={controller.billing}
        overlays={controller.overlays()}
        devices={controller.devices()}
        commands={shellCommands(controller)}
        onClose={controller.onOverlayClose}
        onApproveDaemonLink={controller.onApproveDaemonLink}
        onPreviewDaemonLink={controller.onPreviewDaemonLink}
        onCreateBox={controller.onCreateBox}
        boxSnapshots={controller.boxSnapshots}
        secretProfiles={controller.secretProfiles}
        connections={controller.connections}
        onOpenBilling={() => controller.onOpenSettings('billing')}
        onOpenConnections={controller.onOpenConnections}
        onRename={controller.onDeviceRename}
        telemetryChoicePending={controller.telemetryChoicePending()}
        telemetryChoiceFailed={controller.telemetryChoiceFailed()}
        onTelemetryChoice={controller.onTelemetryChoice}
      />

      <NoticeRail>
        {/* In the order they arrived (a flex `order` per notice, set above),
            so a notice that comes second takes the place below the one
            already up and never moves the button a reader may already be
            reaching for. */}
        <Show when={controller.swUpdate() !== 'none'}>
          <div class="flex min-w-0 max-w-full justify-center" style={{ order: bannerOrder() }}>
            <SwUpdateBanner
              applying={controller.swUpdate() === 'applying'}
              onReload={controller.onApplySwUpdate}
            />
          </div>
        </Show>

        {/* Keyed: each request mounts its own toast, so the next one visibly arrives
            rather than swapping its URL under a pointer that was aimed at the last. */}
        <Show when={controller.openUrlRequests()[0]} keyed>
          {(url) => (
            <div class="flex min-w-0 max-w-full justify-center" style={{ order: toastOrder() }}>
              <OpenUrlToast
                url={url}
                pending={controller.openUrlRequests().length - 1}
                onOpen={controller.onOpenUrlRequest}
                onDismiss={controller.onDismissOpenUrlRequest}
              />
            </div>
          )}
        </Show>

        {/* Keyed for the same reason: a newer request replaces the text, and a
            click aimed at the last one must not copy it. */}
        <Show when={controller.clipboardRequest()} keyed>
          {(text) => (
            <div class="flex min-w-0 max-w-full justify-center" style={{ order: clipboardOrder() }}>
              <ClipboardToast
                text={text}
                onCopy={controller.onCopyClipboardRequest}
                onDismiss={controller.onDismissClipboardRequest}
              />
            </div>
          )}
        </Show>
      </NoticeRail>
    </>
  );
};

export default App;
