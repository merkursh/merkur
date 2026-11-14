/**
 * Perf-only main-thread cadence observer.
 *
 * Every continuous visible rAF interval is emitted as the raw interval the
 * browser supplied. Missed-frame classification is deliberately deferred to
 * the report, where the whole measurement window is available; guessing a
 * refresh rate in this callback would turn a monitor move or VRR interval into
 * fabricated jank. The hot callback owns no growing collection and allocates
 * no per-frame record -- its sink writes directly into the fixed perf ring.
 *
 * Long tasks are a separate browser-owned observation. Their duration is not
 * inferred from an rAF gap: an rAF gap can include scheduling, compositor, or
 * visibility effects, while PerformanceObserver's `longtask` entries are the
 * browser's direct attribution of main-thread occupation.
 *
 * Long animation frames are a third, and say where a slow frame's time went:
 * how long the thread was blocked, how much of the frame was rendering and
 * layout, how much was script, and how much of that script forced a layout.
 * They do not stand in for long tasks: a frame is not a task, and the report
 * measures a task's own duration against a window. Only durations and a count
 * leave this module. A frame's scripts also carry a source URL, a function
 * name and an invoker, and any of them can be a browser extension's, so none
 * is read.
 */

export interface MainThreadFrameMonitorSink {
  noteFrameGap(atMs: number, gapMs: number, longTaskObserverSupported: boolean): void;
  noteLongTask(startAtMs: number, durationMs: number): void;
  noteLongFrame(
    startAtMs: number,
    durationMs: number,
    /** Time the thread could not answer input, as the browser counts it. */
    blockingMs: number,
    /** Total of the frame's attributed scripts. */
    scriptMs: number,
    /** From the start of style and layout to the frame's end; zero for a frame that had none. */
    layoutMs: number,
    /** Style and layout those scripts forced by reading geometry they had invalidated. */
    forcedLayoutMs: number,
  ): void;
}

export interface MainThreadLongTaskEntry {
  readonly startTime: number;
  readonly duration: number;
}

/** The timing fields of a `long-animation-frame` entry, and of its scripts. */
export interface MainThreadLongFrameEntry {
  readonly startTime: number;
  readonly duration: number;
  readonly blockingDuration: number;
  readonly styleAndLayoutStart: number;
  readonly scripts: readonly {
    readonly duration: number;
    readonly forcedStyleAndLayoutDuration: number;
  }[];
}

export interface MainThreadLongTaskObserver {
  flush(): void;
  disconnect(): void;
}

export interface MainThreadFrameMonitorHost {
  readonly timeOriginMs: number;
  requestFrame(callback: (timestampMs: number) => void): number;
  cancelFrame(handle: number): void;
  isVisible(): boolean;
  onVisibilityChange(callback: () => void): () => void;
  observeLongTasks(
    callback: (entries: readonly MainThreadLongTaskEntry[]) => void,
  ): MainThreadLongTaskObserver | null;
  observeLongFrames(
    callback: (entries: readonly MainThreadLongFrameEntry[]) => void,
  ): MainThreadLongTaskObserver | null;
}

function validDuration(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

export interface MainThreadFrameMonitor {
  start(): void;
  /** Publish browser-owned records before requesting a telemetry drain or snapshot. */
  flush(): void;
  stop(): void;
}

export function createMainThreadFrameMonitor(
  host: MainThreadFrameMonitorHost,
  sink: MainThreadFrameMonitorSink,
): MainThreadFrameMonitor {
  let running = false;
  let frameHandle = 0;
  let previousFrameAtMs: number | null = null;
  let removeVisibilityListener: (() => void) | null = null;
  let longTaskObserver: MainThreadLongTaskObserver | null = null;
  let longTaskObserverSupported = false;
  let longFrameObserver: MainThreadLongTaskObserver | null = null;

  const onFrame = (timestampMs: number): void => {
    if (!running) return;
    if (host.isVisible() && Number.isFinite(timestampMs)) {
      const previous = previousFrameAtMs;
      if (previous !== null && timestampMs >= previous) {
        sink.noteFrameGap(
          host.timeOriginMs + timestampMs,
          timestampMs - previous,
          longTaskObserverSupported,
        );
      }
      previousFrameAtMs = timestampMs;
    } else {
      // A background-tab gap is browser throttling, not a missed active frame.
      previousFrameAtMs = null;
    }
    frameHandle = host.requestFrame(onFrame);
  };

  const onVisibilityChange = (): void => {
    // Drop the interval crossing either visibility edge. The next pair of
    // visible callbacks establishes an entirely active interval.
    previousFrameAtMs = null;
  };

  const onLongTasks = (entries: readonly MainThreadLongTaskEntry[]): void => {
    if (!running) return;
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (
        entry === undefined ||
        !Number.isFinite(entry.startTime) ||
        !Number.isFinite(entry.duration) ||
        entry.startTime < 0 ||
        entry.duration < 0
      ) {
        continue;
      }
      sink.noteLongTask(host.timeOriginMs + entry.startTime, entry.duration);
    }
  };

  const onLongFrames = (entries: readonly MainThreadLongFrameEntry[]): void => {
    if (!running) return;
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (
        entry === undefined ||
        !validDuration(entry.startTime) ||
        !validDuration(entry.duration) ||
        !validDuration(entry.blockingDuration) ||
        !validDuration(entry.styleAndLayoutStart)
      ) {
        continue;
      }
      let scriptMs = 0;
      let forcedLayoutMs = 0;
      let scriptsValid = true;
      for (let script = 0; script < entry.scripts.length; script += 1) {
        const timing = entry.scripts[script];
        if (
          timing === undefined ||
          !validDuration(timing.duration) ||
          !validDuration(timing.forcedStyleAndLayoutDuration)
        ) {
          scriptsValid = false;
          break;
        }
        scriptMs += timing.duration;
        forcedLayoutMs += timing.forcedStyleAndLayoutDuration;
      }
      if (!scriptsValid) continue;
      const endMs = entry.startTime + entry.duration;
      sink.noteLongFrame(
        host.timeOriginMs + entry.startTime,
        entry.duration,
        entry.blockingDuration,
        scriptMs,
        // The browser reports zero for a phase the frame never reached.
        entry.styleAndLayoutStart > 0 ? Math.max(0, endMs - entry.styleAndLayoutStart) : 0,
        forcedLayoutMs,
      );
    }
  };

  return {
    start(): void {
      if (running) return;
      running = true;
      previousFrameAtMs = null;
      removeVisibilityListener = host.onVisibilityChange(onVisibilityChange);
      longTaskObserver = host.observeLongTasks(onLongTasks);
      longTaskObserverSupported = longTaskObserver !== null;
      longFrameObserver = host.observeLongFrames(onLongFrames);
      frameHandle = host.requestFrame(onFrame);
    },

    flush(): void {
      longTaskObserver?.flush();
      longFrameObserver?.flush();
    },

    stop(): void {
      if (!running) return;
      host.cancelFrame(frameHandle);
      frameHandle = 0;
      previousFrameAtMs = null;
      // PerformanceObserver callbacks are asynchronous. Keep the sink live
      // while its owner flushes `takeRecords()`, otherwise a long task that
      // ended immediately before a final perf snapshot silently disappears.
      longTaskObserver?.flush();
      longTaskObserver?.disconnect();
      longTaskObserver = null;
      longFrameObserver?.flush();
      longFrameObserver?.disconnect();
      longFrameObserver = null;
      running = false;
      removeVisibilityListener?.();
      removeVisibilityListener = null;
      longTaskObserverSupported = false;
    },
  };
}

/** Production host. Kept here so the state machine above remains deterministic. */
export function browserMainThreadFrameMonitorHost(): MainThreadFrameMonitorHost {
  return {
    timeOriginMs: performance.timeOrigin,
    requestFrame: (callback) => requestAnimationFrame(callback),
    cancelFrame: (handle) => cancelAnimationFrame(handle),
    isVisible: () => document.visibilityState === 'visible',
    onVisibilityChange(callback): () => void {
      document.addEventListener('visibilitychange', callback);
      return () => document.removeEventListener('visibilitychange', callback);
    },
    observeLongTasks(callback): MainThreadLongTaskObserver | null {
      if (
        typeof PerformanceObserver === 'undefined' ||
        !PerformanceObserver.supportedEntryTypes.includes('longtask')
      ) {
        return null;
      }
      const observer = new PerformanceObserver((list) => callback(list.getEntries()));
      observer.observe({ type: 'longtask', buffered: false });
      return {
        flush(): void {
          const pending = observer.takeRecords();
          if (pending.length > 0) callback(pending);
        },
        disconnect(): void {
          observer.disconnect();
        },
      };
    },
    observeLongFrames(callback): MainThreadLongTaskObserver | null {
      if (
        typeof PerformanceObserver === 'undefined' ||
        !PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')
      ) {
        return null;
      }
      const deliver = (entries: readonly PerformanceEntry[]): void => {
        const frames = entries.filter(isLongFrameEntry);
        if (frames.length > 0) callback(frames);
      };
      const observer = new PerformanceObserver((list) => deliver(list.getEntries()));
      observer.observe({ type: 'long-animation-frame', buffered: false });
      return {
        flush(): void {
          deliver(observer.takeRecords());
        },
        disconnect(): void {
          observer.disconnect();
        },
      };
    },
  };
}

/** A `long-animation-frame` entry, by the fields this module reads from it. */
function isLongFrameEntry(
  entry: PerformanceEntry,
): entry is PerformanceEntry & MainThreadLongFrameEntry {
  return (
    'blockingDuration' in entry &&
    'styleAndLayoutStart' in entry &&
    'scripts' in entry &&
    Array.isArray(entry.scripts)
  );
}
