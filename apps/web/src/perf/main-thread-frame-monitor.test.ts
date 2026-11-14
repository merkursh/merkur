import { describe, expect, test } from 'bun:test';

import {
  createMainThreadFrameMonitor,
  type MainThreadFrameMonitorHost,
  type MainThreadLongFrameEntry,
  type MainThreadLongTaskEntry,
  type MainThreadLongTaskObserver,
} from './main-thread-frame-monitor';

function harness(longTasksSupported = true): {
  readonly host: MainThreadFrameMonitorHost;
  frame(timestampMs: number): void;
  visibility(visible: boolean): void;
  longTasks(entries: readonly MainThreadLongTaskEntry[]): void;
  queueLongTasks(entries: readonly MainThreadLongTaskEntry[]): void;
  longFrames(entries: readonly MainThreadLongFrameEntry[]): void;
  queueLongFrames(entries: readonly MainThreadLongFrameEntry[]): void;
  readonly cancelled: number[];
  readonly gaps: Array<[number, number, boolean]>;
  readonly tasks: Array<[number, number]>;
  readonly frames: number[][];
  monitor(): ReturnType<typeof createMainThreadFrameMonitor>;
} {
  let frameCallback: ((timestampMs: number) => void) | null = null;
  let visibilityCallback: (() => void) | null = null;
  let taskCallback: ((entries: readonly MainThreadLongTaskEntry[]) => void) | null = null;
  let pendingTasks: readonly MainThreadLongTaskEntry[] = [];
  let frameEntryCallback: ((entries: readonly MainThreadLongFrameEntry[]) => void) | null = null;
  let pendingFrames: readonly MainThreadLongFrameEntry[] = [];
  let visible = true;
  let nextFrameHandle = 1;
  const cancelled: number[] = [];
  const gaps: Array<[number, number, boolean]> = [];
  const tasks: Array<[number, number]> = [];
  const frames: number[][] = [];
  const host: MainThreadFrameMonitorHost = {
    timeOriginMs: 1_000,
    requestFrame(callback): number {
      frameCallback = callback;
      const handle = nextFrameHandle;
      nextFrameHandle += 1;
      return handle;
    },
    cancelFrame(handle): void {
      cancelled.push(handle);
    },
    isVisible: () => visible,
    onVisibilityChange(callback): () => void {
      visibilityCallback = callback;
      return () => {
        visibilityCallback = null;
      };
    },
    observeLongTasks(callback): MainThreadLongTaskObserver | null {
      if (!longTasksSupported) return null;
      taskCallback = callback;
      return {
        flush(): void {
          if (pendingTasks.length > 0) callback(pendingTasks);
          pendingTasks = [];
        },
        disconnect(): void {
          taskCallback = null;
        },
      };
    },
    observeLongFrames(callback): MainThreadLongTaskObserver | null {
      if (!longTasksSupported) return null;
      frameEntryCallback = callback;
      return {
        flush(): void {
          if (pendingFrames.length > 0) callback(pendingFrames);
          pendingFrames = [];
        },
        disconnect(): void {
          frameEntryCallback = null;
        },
      };
    },
  };
  return {
    host,
    frame(timestampMs): void {
      const callback = frameCallback;
      if (callback === null) throw new Error('frame callback is not armed');
      callback(timestampMs);
    },
    visibility(nextVisible): void {
      visible = nextVisible;
      visibilityCallback?.();
    },
    longTasks(entries): void {
      taskCallback?.(entries);
    },
    queueLongTasks(entries): void {
      pendingTasks = entries;
    },
    longFrames(entries): void {
      frameEntryCallback?.(entries);
    },
    queueLongFrames(entries): void {
      pendingFrames = entries;
    },
    cancelled,
    gaps,
    tasks,
    frames,
    monitor() {
      return createMainThreadFrameMonitor(host, {
        noteFrameGap: (atMs, gapMs, supported) => gaps.push([atMs, gapMs, supported]),
        noteLongTask: (atMs, durationMs) => tasks.push([atMs, durationMs]),
        noteLongFrame: (...fields) => frames.push(fields),
      });
    },
  };
}

describe('main-thread frame monitor', () => {
  test('records raw visible rAF gaps without classifying a refresh rate', () => {
    const testHost = harness();
    const monitor = testHost.monitor();
    monitor.start();
    testHost.frame(10);
    testHost.frame(14.167);
    testHost.frame(22.5);
    expect(testHost.gaps).toEqual([
      [1_014.167, 4.167, true],
      [1_022.5, 8.333, true],
    ]);
  });

  test('drops intervals crossing hidden and visible lifecycle edges', () => {
    const testHost = harness();
    const monitor = testHost.monitor();
    monitor.start();
    testHost.frame(10);
    testHost.visibility(false);
    testHost.frame(5_000);
    testHost.visibility(true);
    testHost.frame(5_010);
    testHost.frame(5_026.667);
    expect(testHost.gaps).toHaveLength(1);
    expect(testHost.gaps[0]?.[0]).toBe(6_026.667);
    expect(testHost.gaps[0]?.[1]).toBeCloseTo(16.667, 6);
    expect(testHost.gaps[0]?.[2]).toBe(true);
  });

  test('records only valid browser-attributed long tasks and exposes support', () => {
    const testHost = harness();
    const monitor = testHost.monitor();
    monitor.start();
    testHost.frame(0);
    testHost.frame(16.667);
    testHost.longTasks([
      { startTime: 5, duration: 52 },
      { startTime: Number.NaN, duration: 60 },
      { startTime: 9, duration: -1 },
    ]);
    expect(testHost.gaps[0]?.[2]).toBe(true);
    expect(testHost.tasks).toEqual([[1_005, 52]]);

    const unsupported = harness(false);
    const unsupportedMonitor = unsupported.monitor();
    unsupportedMonitor.start();
    unsupported.frame(0);
    unsupported.frame(16.667);
    expect(unsupported.gaps[0]?.[2]).toBe(false);
  });

  test('a long frame is reduced to where its time went, and names nothing that ran in it', () => {
    const testHost = harness();
    const monitor = testHost.monitor();
    monitor.start();
    // Each script as the browser states it: a monitor that read what identifies one throws here.
    const script = (duration: number, forcedStyleAndLayoutDuration: number) =>
      Object.defineProperties(
        { duration, forcedStyleAndLayoutDuration },
        Object.fromEntries(
          ['sourceURL', 'sourceFunctionName', 'invoker', 'invokerType', 'name'].map((field) => [
            field,
            {
              get(): never {
                throw new Error(`${field} was read`);
              },
            },
          ]),
        ),
      );
    testHost.longFrames([
      {
        startTime: 100,
        duration: 180,
        blockingDuration: 96,
        styleAndLayoutStart: 250,
        scripts: [script(120, 14), script(22, 0)],
      },
      // No rendering at all: the browser states zero for the phase.
      { startTime: 400, duration: 60, blockingDuration: 10, styleAndLayoutStart: 0, scripts: [] },
      // Refused whole: a negative or non-finite field is not a measurement.
      { startTime: 500, duration: 70, blockingDuration: -1, styleAndLayoutStart: 0, scripts: [] },
      {
        startTime: 600,
        duration: 70,
        blockingDuration: 5,
        styleAndLayoutStart: 0,
        scripts: [script(Number.NaN, 0)],
      },
    ]);
    expect(testHost.frames).toEqual([
      // start, duration, blocking, script, layout (250 → 280), forced layout
      [1_100, 180, 96, 142, 30, 14],
      [1_400, 60, 10, 0, 0, 0],
    ]);
    // Long frames do not stand in for long tasks.
    expect(testHost.tasks).toEqual([]);
  });

  test('stop and a snapshot flush drain pending long frames as they do long tasks', () => {
    const testHost = harness();
    const monitor = testHost.monitor();
    monitor.start();
    const frame = (startTime: number): MainThreadLongFrameEntry => ({
      startTime,
      duration: 55,
      blockingDuration: 5,
      styleAndLayoutStart: 0,
      scripts: [],
    });
    testHost.queueLongFrames([frame(7)]);
    monitor.flush();
    monitor.flush();
    testHost.queueLongFrames([frame(9)]);
    monitor.stop();
    testHost.longFrames([frame(11)]);
    expect(testHost.frames.map((fields) => fields[0])).toEqual([1_007, 1_009]);
  });

  test('start and stop are idempotent and stale callbacks stay inert', () => {
    const testHost = harness();
    const monitor = testHost.monitor();
    monitor.start();
    monitor.start();
    testHost.frame(1);
    monitor.stop();
    monitor.stop();
    testHost.frame(2);
    testHost.longTasks([{ startTime: 2, duration: 60 }]);
    expect(testHost.cancelled).toEqual([2]);
    expect(testHost.gaps).toEqual([]);
    expect(testHost.tasks).toEqual([]);
  });

  test('stop flushes observer-owned long-task records before fencing callbacks', () => {
    const testHost = harness();
    const monitor = testHost.monitor();
    monitor.start();
    testHost.queueLongTasks([{ startTime: 7, duration: 61 }]);
    monitor.stop();
    testHost.longTasks([{ startTime: 9, duration: 70 }]);
    expect(testHost.tasks).toEqual([[1_007, 61]]);
  });

  test('snapshot flush drains pending records once without interrupting observation', () => {
    const testHost = harness();
    const monitor = testHost.monitor();
    monitor.start();
    testHost.frame(10);
    testHost.queueLongTasks([{ startTime: 7, duration: 61 }]);
    monitor.flush();
    monitor.flush();
    testHost.frame(26);
    testHost.longTasks([{ startTime: 80, duration: 55 }]);
    expect(testHost.tasks).toEqual([
      [1_007, 61],
      [1_080, 55],
    ]);
    expect(testHost.gaps).toEqual([[1_026, 16, true]]);
    expect(testHost.cancelled).toEqual([]);
    monitor.stop();
  });
});
