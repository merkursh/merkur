import { type Component, For, Show } from 'solid-js';

import type { BoxSnapshotsSource } from '../app/box-snapshots';
import type { TelemetryConsentState } from '../app/createAppController';
import { createDataRequest } from '../app/data-request';
import type { SecretProfilesSource } from '../app/secret-profiles';
import BuildVerification from '../components/BuildVerification';
import ToggleSwitch from '../components/ToggleSwitch';
import { LOCALE } from '../lib/locale';
import type { TelemetryWorkerStats } from '../telemetry-worker-protocol';
import ChangePasswordForm from './ChangePasswordForm';
import DataTransferSettings from './DataTransferSettings';
import DeleteAccountForm from './DeleteAccountForm';

interface Props {
  readonly telemetryConsent: TelemetryConsentState;
  /** The choice being saved, or null. */
  readonly telemetryChoicePending: boolean | null;
  readonly telemetryChoiceFailed: boolean;
  readonly telemetryStats: TelemetryWorkerStats | null;
  readonly username: string | null;
  onLogout(): Promise<void>;
  onChangePassword(
    currentPassword: string,
    newPassword: string,
    signal: AbortSignal,
  ): Promise<void>;
  readonly deletionCancelled: boolean;
  onDeleteAccount(password: string, signal: AbortSignal): Promise<number>;
  onTelemetryChoice(enabled: boolean): void;
  /** The account's snapshots, which a data transfer covers, and its token. */
  readonly boxSnapshots: BoxSnapshotsSource;
  readonly secretProfiles: SecretProfilesSource;
}

/** The scope the machine list's one-time question states, in one line. */
const TELEMETRY_SCOPE = 'Timings and counts, never what you type or see.';
const TELEMETRY_SAVE_FAILED = 'Your choice was not saved. Try again.';

/**
 * Who is signed in: the screen's one display moment. An address has no spaces,
 * so it breaks before a dot or the at sign, and anywhere only when a part
 * alone is too long.
 */
const IDENTITY_CLASS =
  'm-0 font-display text-[26px] font-normal leading-[1.15] tracking-[-0.01em] text-ink [overflow-wrap:anywhere] frame:text-[30px]';

/**
 * Who is signed in and the way out, then the account's reporting choice and
 * its password.
 *
 * The reporting switch is the same choice the machine list asks for once. Off
 * and not yet chosen look alike here because they act alike: nothing is sent. A
 * failed save takes the description's cell, so the row keeps its height and the
 * switch returns to what the account holds.
 *
 * Logging out is also one press from the machine list — this is the second
 * place it lives rather than the only one, because a settings screen is where
 * people look for it and the home header is where they need it.
 *
 * Taking the data elsewhere sits just above the way to delete the account, and
 * both read the one transfer: deleting during one ends it, which the deletion
 * form says before it asks.
 */
const AccountSettings: Component<Props> = (props) => {
  const transfer = createDataRequest(() => props.boxSnapshots);
  return (
    <>
      <div class="flex shrink-0 items-end justify-between gap-4 px-[2px]">
        <div class="min-w-0">
          <Show when={props.username} fallback={<h2 class={IDENTITY_CLASS}>Signed in</h2>}>
            {(username) => (
              <>
                <p class="pref-caption">Signed in as</p>
                <h2 class={IDENTITY_CLASS}>
                  <For each={username().split(/(?=[.@])/)}>
                    {(part) => (
                      <>
                        <wbr />
                        {part}
                      </>
                    )}
                  </For>
                </h2>
              </>
            )}
          </Show>
        </div>
        <button
          type="button"
          onClick={() => void props.onLogout()}
          class="btn-secondary btn-sm shrink-0"
        >
          Log out
        </button>
      </div>

      <div class="pref-group">
        <div class="pref-row">
          <span class="min-w-0 flex-1">
            <span class="pref-name">Performance reporting</span>
            <span class="swap">
              <Show
                when={props.telemetryStats}
                fallback={
                  <span class="pref-sub" data-on={!props.telemetryChoiceFailed}>
                    {TELEMETRY_SCOPE}
                  </span>
                }
              >
                {(stats) => (
                  <span class="pref-sub tabular-nums" data-on={!props.telemetryChoiceFailed}>
                    {formatBytes(stats().bytesShipped)} shipped ·{' '}
                    {stats().rowsShipped.toLocaleString(LOCALE)} rows
                    <Show when={stats().recordsLost > 0}>
                      {' '}
                      · {stats().recordsLost.toLocaleString(LOCALE)} lost
                    </Show>
                    <Show when={stats().sendFailures > 0}> · {stats().sendFailures} failed</Show>
                    <Show when={stats().budgetExhausted}>
                      <span class="text-warn"> · budget reached, stopped</span>
                    </Show>
                  </span>
                )}
              </Show>
              <span class="pref-sub text-badink" role="alert" data-on={props.telemetryChoiceFailed}>
                {props.telemetryChoiceFailed ? TELEMETRY_SAVE_FAILED : ''}
              </span>
              <span class="pref-sub" aria-hidden="true">
                {TELEMETRY_SAVE_FAILED}
              </span>
            </span>
          </span>
          <ToggleSwitch
            label="Performance reporting"
            checked={props.telemetryChoicePending ?? props.telemetryConsent === 'on'}
            busy={props.telemetryChoicePending !== null}
            onChange={props.onTelemetryChoice}
          />
        </div>
        <ChangePasswordForm username={props.username} onChangePassword={props.onChangePassword} />
      </div>

      <DataTransferSettings transfer={transfer} secrets={props.secretProfiles} />

      <DeleteAccountForm
        username={props.username}
        deletionCancelled={props.deletionCancelled}
        transferOpen={() => transfer.status().requestedAt !== null}
        onDeleteAccount={props.onDeleteAccount}
        onLogout={props.onLogout}
      />

      <BuildVerification />
    </>
  );
};

export default AccountSettings;

/** Binary units, because a shipment budget is compared against an allowance. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}
