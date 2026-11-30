import { describe, expect, test } from 'bun:test';

import type { WorkerCommand } from '../terminal-worker-protocol';
import { createSessionEpochCommandGate } from './session-epoch-command';

type SessionEpochCommand = Extract<WorkerCommand, { kind: 'session_epoch' }>;

describe('terminal session epoch command gate', () => {
  test('two auths before readiness publish one fence and keep the newest token', () => {
    const posted: SessionEpochCommand[] = [];
    const gate = createSessionEpochCommandGate((command) => posted.push(command));

    gate.notify(2);
    gate.notify(3);
    expect(posted).toEqual([]);
    gate.markReady();

    expect(posted).toEqual([{ kind: 'session_epoch' }]);
    expect(gate.currentFenceToken()).toBe(3);
  });

  test('two auths after readiness publish a fence each', () => {
    const posted: SessionEpochCommand[] = [];
    const gate = createSessionEpochCommandGate((command) => posted.push(command));
    gate.markReady();

    gate.notify(2);
    gate.notify(3);

    expect(posted).toEqual([{ kind: 'session_epoch' }, { kind: 'session_epoch' }]);
    expect(gate.currentFenceToken()).toBe(3);
  });

  test('a replayed owner names the same fence token', () => {
    const gate = createSessionEpochCommandGate(() => {});
    expect(gate.currentFenceToken()).toBeNull();
    // The epoch handoff notifies at transport connect and again when the worker
    // becomes ready: one transport lineage, whose token is what the worker
    // reports its first display under.
    gate.notify(3);
    gate.markReady();
    gate.notify(3);
    expect(gate.currentFenceToken()).toBe(3);
  });

  test('a first display reported before main learns its fence is released by that fence', () => {
    const gate = createSessionEpochCommandGate<string>(() => {});
    gate.markReady();
    // The worker read fence 1 from the display ring and painted before the
    // transport's ready reached main; it reports a fence's first display once.
    expect(gate.firstDisplay(1, 'display_snapshot')).toBe(false);
    expect(gate.notify(1)).toBe('display_snapshot');
    // Released once: a replayed owner for the same fence brings nothing.
    expect(gate.notify(1)).toBeNull();
  });

  test('a held first display is not released by another fence', () => {
    const gate = createSessionEpochCommandGate<string>(() => {});
    expect(gate.firstDisplay(2, 'display_snapshot')).toBe(false);
    expect(gate.notify(1)).toBeNull();
    expect(gate.notify(2)).toBe('display_snapshot');
  });

  test('a first display behind the current fence is dropped, not held', () => {
    const gate = createSessionEpochCommandGate<string>(() => {});
    gate.notify(2);
    expect(gate.firstDisplay(1, 'display_snapshot')).toBe(false);
    expect(gate.notify(2)).toBeNull();
    expect(gate.firstDisplay(2, 'display_resume')).toBe(true);
  });

  test('readiness with no epoch publishes nothing', () => {
    const posted: SessionEpochCommand[] = [];
    const gate = createSessionEpochCommandGate((command) => posted.push(command));
    gate.markReady();
    expect(posted).toEqual([]);
  });
});
