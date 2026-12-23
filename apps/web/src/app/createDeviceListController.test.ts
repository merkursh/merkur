import { expect, test } from 'bun:test';
import * as AtomRegistry from 'effect/reactivity/AtomRegistry';
import { children, createRenderEffect, createRoot, flush } from 'solid-js';
import { RegistryContext } from '../lib/atom-solid';

// The API client reads the page origin when it loads.
if (globalThis.location === undefined) {
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'https://merkur.test' },
    configurable: true,
  });
}
const { accountTelemetryAtom, deviceEventsTokenAtom } = await import(
  '../hooks/device-events-atoms'
);
const { createDeviceListController } = await import('./createDeviceListController');

test('its owner going ends the stream and writes no state on the way', () => {
  const registry = AtomRegistry.make();
  const telemetry: Array<boolean | null | undefined> = [];
  let dispose = (): void => undefined;
  createRoot((disposeRoot) => {
    dispose = disposeRoot;
    const tree = RegistryContext({
      value: registry,
      get children() {
        createDeviceListController({
          setAccessToken: () => undefined,
          onSessionRejected: () => undefined,
          onBrowserSessionsChanged: () => undefined,
          onSecretsChanged: () => undefined,
          onBillingChanged: () => undefined,
          onAccountTelemetryChanged: (enabled) => telemetry.push(enabled),
          reportStreamFailure: () => undefined,
        });
        return null;
      },
    });
    const resolved = children(() => tree);
    createRenderEffect(resolved, () => undefined);
  });
  flush();
  registry.set(accountTelemetryAtom, true);
  expect(telemetry).toEqual([true]);

  // Solid rethrows here what a cleanup threw.
  dispose();
  flush();
  expect(telemetry).toEqual([true]);
  expect(registry.get(deviceEventsTokenAtom)).toBeNull();
  expect(registry.get(accountTelemetryAtom)).toBeUndefined();
});
