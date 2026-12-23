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
const { accountTelemetryAtom, billingChangedAtom, deviceEventsTokenAtom } = await import(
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

test('a plan bought elsewhere gives the list its slots and command without a reload', async () => {
  const registry = AtomRegistry.make();
  const originalFetch = globalThis.fetch;
  let limit = 0;
  let asked = 0;
  const ready = Promise.withResolvers<void>();
  globalThis.fetch = Object.assign(
    async () => {
      asked += 1;
      return Response.json({
        command: limit === 0 ? null : 'install --token t',
        expiresAt: limit === 0 ? null : Date.now() + 600_000,
        machineUsage: { used: 0, limit },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  let dispose = (): void => undefined;
  let list: ReturnType<typeof createDeviceListController> | undefined;
  createRoot((disposeRoot) => {
    dispose = disposeRoot;
    const tree = RegistryContext({
      value: registry,
      get children() {
        list = createDeviceListController({
          setAccessToken: () => undefined,
          onSessionRejected: () => undefined,
          onBrowserSessionsChanged: () => undefined,
          onSecretsChanged: () => undefined,
          onBillingChanged: () => undefined,
          onAccountTelemetryChanged: () => undefined,
          reportStreamFailure: () => undefined,
        });
        return null;
      },
    });
    const resolved = children(() => tree);
    createRenderEffect(resolved, () => undefined);
    createRenderEffect(
      () => list?.linkCommandStatus(),
      (status) => {
        if (status === 'ready') ready.resolve();
      },
    );
  });
  try {
    // While a terminal is up the list asks for nothing.
    registry.set(billingChangedAtom, 1);
    expect(asked).toBe(0);
    await list?.refreshLink('token');
    flush();
    expect(list?.machineUsage()).toEqual({ used: 0, limit: 0 });
    expect(list?.linkCommandStatus()).toBe('limited');

    limit = 3;
    registry.set(billingChangedAtom, 2);
    await ready.promise;
    expect(list?.machineUsage()).toEqual({ used: 0, limit: 3 });
  } finally {
    dispose();
    flush();
    globalThis.fetch = originalFetch;
  }
});
