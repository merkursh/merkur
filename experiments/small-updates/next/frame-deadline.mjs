// How late can an update reach a worker and still be on the next frame, and how steady is that
// worker's frame clock? Chromium, a WebGL or WebGPU canvas owned by a worker, committed in the task
// that receives the message, as the terminal worker does. Which displayed frame took a commit is
// read from the compositor's own trace, not guessed.
//
//   NODE_PATH=$(npm root -g) node frame-deadline.mjs SECONDS webgl|webgpu HEADED
//
// It needs a display (Xvfb will do): headless Chromium does not draw the canvas. QUIET=1 stops the
// worker's frame clock, as the terminal worker does when it has nothing to draw.
import { createRequire } from 'node:module';

const print = (...words) => process.stdout.write(`${words.join(' ')}\n`);

const { chromium } = createRequire(import.meta.url)('playwright');
const [seconds = '20', api = 'webgl', headed] = process.argv.slice(2);

const drawer = `
  let gl, ctx, device; const frames = [], commits = []; let on = true, n = 0;
  onmessage = async ({ data, ports }) => {
    if (data.canvas) {
      if (data.api === 'webgl') gl = data.canvas.getContext('webgl2');
      else {
        const adapter = await navigator.gpu?.requestAdapter();
        if (!adapter) { postMessage({ failed: 'no WebGPU adapter' }); return; }
        device = await adapter.requestDevice();
        ctx = data.canvas.getContext('webgpu');
        ctx.configure({ device, format: navigator.gpu.getPreferredCanvasFormat() });
      }
      ports[0].onmessage = ({ data: sent }) => {
        const got = performance.now(); n++;
        if (gl) { gl.clearColor((n % 251) / 251, 0.5, 0.5, 1); gl.clear(gl.COLOR_BUFFER_BIT); gl.flush(); }
        else {
          const e = device.createCommandEncoder();
          e.beginRenderPass({ colorAttachments: [{ view: ctx.getCurrentTexture().createView(),
            clearValue: [(n % 251) / 251, 0.5, 0.5, 1], loadOp: 'clear', storeOp: 'store' }] }).end();
          device.queue.submit([e.finish()]);
        }
        performance.mark('commit-' + n); commits.push([n, sent, got, performance.now()]);
      };
      const tick = (at) => { frames.push([at, performance.now()]); if (on && !(data.quiet && frames.length > 200)) requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
      postMessage({ ready: true });
    } else if (data.stop) { on = false; postMessage({ frames, commits }); }
  };`;
// Updates at instants that have nothing to do with the display's frames.
const sender = `
  onmessage = ({ data, ports }) => {
    const port = ports[0];
    const next = () => setTimeout(() => {
      const until = performance.now() + Math.random() * 4; while (performance.now() < until);
      port.postMessage(performance.timeOrigin + performance.now()); next();
    }, 35 + Math.random() * 30);
    next();
  };`;

const browser = await chromium.launch({
  headless: !headed,
  args: [
    '--enable-unsafe-webgpu',
    '--enable-features=Vulkan',
    '--use-webgpu-adapter=swiftshader',
    '--ignore-gpu-blocklist',
  ],
});
const page = await browser.newPage();
// WebGPU needs a secure origin; nothing leaves this machine.
await page.route('**/*', (route) =>
  route.fulfill({ contentType: 'text/html', body: '<canvas width=640 height=400></canvas>' }),
);
await page.goto('http://localhost/');
// Playwright's own tracing cannot size the buffer, and a full one keeps only the end.
const cdp = await browser.newBrowserCDPSession();
await cdp.send('Tracing.start', {
  transferMode: 'ReturnAsStream',
  traceConfig: {
    recordMode: 'recordUntilFull',
    traceBufferSizeInKb: 800_000,
    includedCategories: ['blink.user_timing', 'viz'],
    excludedCategories: ['*'],
  },
});
const seen = await page.evaluate(
  async ({ drawer, sender, seconds, api, quiet }) => {
    const make = (text) =>
      new Worker(URL.createObjectURL(new Blob([text], { type: 'text/javascript' })));
    const draw = make(drawer),
      send = make(sender),
      link = new MessageChannel();
    const canvas = document.querySelector('canvas').transferControlToOffscreen();
    const answer = () =>
      new Promise((done) => {
        draw.onmessage = (e) => done(e.data);
      });
    const ready = answer();
    draw.postMessage({ canvas, api, quiet }, [canvas, link.port2]);
    const first = await ready;
    if (first.failed) return first;
    send.postMessage(0, [link.port1]);
    // The page shows the worker's surface only with a frame of its own made after the first commit.
    for (let i = 0; i < 60; i++) {
      document.body.style.background = i % 2 ? '#fff' : '#fefefe';
      await new Promise(requestAnimationFrame);
    }
    await new Promise((done) => setTimeout(done, seconds * 1000));
    const all = answer();
    draw.postMessage({ stop: 1 });
    return all;
  },
  { drawer, sender, seconds: Number(seconds), api, quiet: Boolean(process.env.QUIET) },
);
const ended = new Promise((done) => cdp.once('Tracing.tracingComplete', done));
await cdp.send('Tracing.end');
const { stream } = await ended;
const parts = [];
for (let eof = false; !eof; ) {
  const part = await cdp.send('IO.read', { handle: stream, size: 1 << 20 });
  parts.push(Buffer.from(part.data, part.base64Encoded ? 'base64' : 'utf8'));
  eof = part.eof;
}
const version = browser.version();
await browser.close();
if (seen.failed) {
  print(seen.failed);
  process.exit(1);
}
const trace = JSON.parse(Buffer.concat(parts)).traceEvents;

const at = (list, q) =>
  list.length
    ? list.toSorted((a, b) => a - b)[Math.min(list.length - 1, Math.floor(q * list.length))]
    : NaN;
const say = (name, list) =>
  print(
    name.padEnd(46),
    [0.01, 0.05, 0.5, 0.95, 0.99].map((q) => at(list, q).toFixed(2)).join('  '),
    ' n',
    list.length,
  );
print(
  'Chromium',
  version,
  api,
  headed ? 'headed' : 'headless',
  process.env.QUIET ? 'frame clock off' : 'frame clock on',
  '  1%  5%  50%  95%  99%',
);
const stamps = seen.frames.map((f) => f[0]);
const gaps = stamps.slice(1).map((s, i) => s - stamps[i]);
say('frame interval, ms', gaps);
say(
  'callback after its frame time, ms',
  seen.frames.map((f) => f[1] - f[0]),
);
// The frame clock against one straight line: what a daemon that extrapolates would be wrong by.
const period = at(gaps, 0.5);
for (const ahead of [1, 5, 13, 60, 300]) {
  const wrong = [];
  for (let i = 64; i + ahead < stamps.length; i++) {
    const span = Math.round((stamps[i] - stamps[i - 64]) / period);
    const own = (stamps[i] - stamps[i - 64]) / span;
    const off = (stamps[i + ahead] - stamps[i]) / own;
    wrong.push((off - Math.round(off)) * own);
  }
  say(`frame predicted ${ahead} ahead, wrong by ms`, wrong);
}
// Each commit, the draw that took it, and the frame that draw belonged to. Drawn for the frame that
// had already begun when the message came, it is on screen one period after that frame began.
const by = (name) => trace.filter((e) => e.name === name).sort((a, b) => a.ts - b.ts);
const marks = by('commit-1')
  .concat(trace.filter((e) => /^commit-\d+$/.test(e.name) && e.name !== 'commit-1'))
  .sort((a, b) => a.ts - b.ts);
const canvas = new Map();
for (const e of by('Surface::CommitFrame'))
  canvas.set(e.args.SurfaceId, [...(canvas.get(e.args.SurfaceId) ?? []), e.ts]);
const taken = [...canvas.values()].sort((a, b) => b.length - a.length)[0] ?? [];
const draws = by('DisplayScheduler::DrawAndSwap').map((e) => e.ts);
const begins = by('DisplayScheduler::BeginFrame').map((e) => [
  e.ts,
  e.args.args.frame_time_us,
  e.args.args.interval_us,
]);
const after = (list, ts) => list.find((t) => t >= ts);
const frameOf = (ts) => begins.findLast((b) => b[0] <= ts);
const rows = [];
for (const mark of marks) {
  const n = Number(mark.name.slice(7)),
    commit = seen.commits.find((c) => c[0] === n);
  const reached = after(taken, mark.ts),
    drawn = reached && after(draws, reached),
    frame = drawn && frameOf(drawn);
  if (!commit || !frame) continue;
  const toTrace = mark.args.data.callTime / 1000 - mark.args.data.startTime;
  const got = commit[2] + toTrace,
    begun = frame[1] / 1000,
    interval = frame[2] / 1000;
  const early = Math.floor((got - begun) / interval); // 0: the frame under way took it; -1: the next
  rows.push({ into: got - begun - early * interval, late: -early, travel: reached / 1000 - got });
}
if (draws.length < marks.length / 2) {
  print('the canvas was not shown: run it again');
  process.exit(1);
}
say(
  'message to the compositor, ms',
  rows.map((r) => r.travel),
);
print('arrival, ms into the frame -> share still drawn for that frame');
for (let ms = 0; ms < 17; ms++) {
  const some = rows.filter((r) => Math.floor(r.into) === ms);
  if (some.length)
    print(
      String(ms).padStart(3),
      `${String(Math.round((100 * some.filter((r) => r.late === 0).length) / some.length)).padStart(4)}%`,
      ' n',
      some.length,
      ' worst',
      Math.max(...some.map((r) => r.late)),
      'frames later',
    );
}
if (process.env.DEBUG) {
  print(
    'commits',
    seen.commits.length,
    'marks',
    marks.length,
    'draws',
    draws.length,
    'begins',
    begins.length,
  );
  for (const [id, ts] of canvas) print(id, ts.length, ((ts.at(-1) - ts[0]) / 1e6).toFixed(1), 's');
  print('marks span', ((marks.at(-1).ts - marks[0].ts) / 1e6).toFixed(1));
}
