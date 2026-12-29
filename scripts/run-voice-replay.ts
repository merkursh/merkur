/**
 * Replays recorded speech through Merkur's voice input in Chromium and reports
 * word error rate and release-to-text latency per model.
 *
 *   bun run scripts/run-voice-replay.ts --corpus <dir> --vad-model <ggml-silero.bin>
 *     --model <file> [--model <file>…] [--tier small|medium|large]
 *     [--final-threads N] [--partial-threads N] [--beam N] [--mode prose|command]
 *     [--vocabulary <file>] [--release-tail-ms N] [--limit N] [--out <results.json>]
 *     [--chromium <executable>]
 *
 * The corpus is a directory of `<id>.<audio>` recordings (anything ffmpeg
 * reads) beside `<id>.txt` references. The page (`voice-replay-page.ts`) runs
 * the production controller, capture worklet and voice worker against a
 * MediaStream playing each recording in real time, so partials compete with
 * the final exactly as they do on a device; only the microphone is replaced.
 * Needs the whisper-wasm build (`bun run build:wasm`).
 * The speech detector is the shipped one (`VOICE_VAD_MODEL`) for every
 * candidate: only the recogniser is compared. Each candidate runs as the
 * `--tier` it would ship as (default `small`), on that tier's engine.
 *
 * The latency is this machine's; the model choice needs the same run on the
 * target device. Word error rate is scored after one normalisation applied to
 * reference and hypothesis alike: lower case, a few spoken forms
 * (`mr` → `mister`), and punctuation removed.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { VOICE_TIERS, type VoiceTier } from '@merkur/whisper-wasm/model';
import { chromium } from '@playwright/test';
import type { BunPlugin } from 'bun';
import type { ReplayClipResult, ReplayConfig, ReplayModelResult } from './voice-replay-page';

const ROOT = resolve(import.meta.dir, '..');
const PKG = join(ROOT, 'packages/whisper-wasm/pkg');
const PLAYBACK_RATE = 48_000;

interface Options {
  readonly corpus: string;
  readonly models: readonly string[];
  readonly vadModel: string;
  readonly tier: VoiceTier;
  readonly finalThreads: number;
  readonly partialThreads: number;
  readonly beam: number;
  readonly mode: 'prose' | 'command';
  readonly vocabulary: string;
  readonly releaseTailMs: number;
  readonly limit: number;
  readonly out: string | null;
  /** A Chromium other than the one Playwright downloaded for its version. */
  readonly chromium: string | undefined;
}

function parseOptions(argv: readonly string[]): Options {
  // A name may repeat (`--model`): each keeps every value, in order.
  const values = new Map<string, string[]>();
  for (const [index, key] of argv.entries()) {
    if (index % 2 === 1) continue;
    const name = key.startsWith('--') ? key.slice(2) : undefined;
    const value = argv[index + 1];
    if (name === undefined || value === undefined) {
      throw new Error(`Expected --name value pairs, got ${key}`);
    }
    values.set(name, [...(values.get(name) ?? []), value]);
  }
  const one = (name: string): string | undefined => values.get(name)?.at(-1);
  const corpus = one('corpus');
  const models = values.get('model') ?? [];
  const vadModel = one('vad-model');
  if (corpus === undefined || vadModel === undefined || models.length === 0) {
    throw new Error('Usage: --corpus <dir> --vad-model <ggml-silero.bin> --model <ggml.bin> […]');
  }
  // The app's rule (`voice-browser.ts`): every core but one, at most four.
  const finalThreads = Number(one('final-threads') ?? Math.max(1, Math.min(4, cpus().length - 1)));
  const mode = one('mode') ?? 'prose';
  if (mode !== 'prose' && mode !== 'command') throw new Error(`Unknown --mode ${mode}`);
  const vocabulary = one('vocabulary');
  const tier = VOICE_TIERS.find((candidate) => candidate === (one('tier') ?? 'small'));
  if (tier === undefined) throw new Error(`Unknown --tier ${one('tier')}`);
  return {
    corpus: resolve(corpus),
    models: models.map((model) => resolve(model)),
    vadModel: resolve(vadModel),
    tier,
    finalThreads,
    partialThreads: Number(one('partial-threads') ?? Math.max(1, finalThreads - 1)),
    beam: Number(one('beam') ?? 1),
    mode,
    vocabulary: vocabulary === undefined ? '' : readFileSync(vocabulary, 'utf8'),
    releaseTailMs: Number(one('release-tail-ms') ?? 0),
    limit: Number(one('limit') ?? Number.POSITIVE_INFINITY),
    out: one('out') ?? null,
    chromium: one('chromium'),
  };
}

/** Samples of one clip, mono f32le at the playback rate. */
type ClipPcm = Uint8Array<ArrayBuffer>;

async function decodeClip(path: string): Promise<ClipPcm> {
  const child = Bun.spawn(
    [
      'ffmpeg',
      '-v',
      'error',
      '-i',
      path,
      '-ac',
      '1',
      '-ar',
      `${PLAYBACK_RATE}`,
      '-f',
      'f32le',
      '-',
    ],
    { stdout: 'pipe', stderr: 'inherit' },
  );
  const bytes = new Uint8Array(await new Response(child.stdout).arrayBuffer());
  if ((await child.exited) !== 0) throw new Error(`ffmpeg could not decode ${path}`);
  return bytes;
}

async function loadCorpus(
  directory: string,
  limit: number,
): Promise<Map<string, { readonly pcm: ClipPcm; readonly reference: string }>> {
  const clips = new Map<string, { readonly pcm: ClipPcm; readonly reference: string }>();
  const audio = readdirSync(directory)
    .filter((name) => extname(name) !== '.txt')
    .sort();
  for (const name of audio) {
    if (clips.size >= limit) break;
    const id = basename(name, extname(name));
    const reference = join(directory, `${id}.txt`);
    if (!existsSync(reference)) continue;
    clips.set(id, {
      pcm: await decodeClip(join(directory, name)),
      reference: readFileSync(reference, 'utf8').trim(),
    });
  }
  return clips;
}

/** The modules' scripts, served beside the bundles, where their pthreads find them. */
const VOICE_MODULES = new Map([
  ['@merkur/whisper-wasm/pkg', 'whisper-wasm'],
  ['@merkur/whisper-wasm/pkg-streaming', 'streaming-wasm'],
  ['@merkur/whisper-wasm/pkg-streaming-relaxed', 'streaming-relaxed-wasm'],
]);

const voicePkg: BunPlugin = {
  name: 'whisper-pkg',
  setup(build) {
    build.onResolve({ filter: /^@merkur\/whisper-wasm\/pkg/ }, (args) => {
      const name = VOICE_MODULES.get(args.path);
      return name === undefined ? undefined : { path: `./${name}.js`, external: true };
    });
  },
};

const VOICE_MODULE_FILES = new Set(
  [...VOICE_MODULES.values()].flatMap((name) => [`/${name}.js`, `/${name}.wasm`]),
);

async function bundle(): Promise<Map<string, string>> {
  const result = await Bun.build({
    entrypoints: [
      join(ROOT, 'scripts/voice-replay-page.ts'),
      join(ROOT, 'apps/web/src/voice-worker.ts'),
      join(ROOT, 'apps/web/src/voice/voice-capture-worklet.ts'),
    ],
    target: 'browser',
    format: 'esm',
    naming: '[name].[ext]',
    plugins: [voicePkg],
  });
  if (!result.success) throw new Error(result.logs.map(String).join('\n'));
  const files = new Map<string, string>();
  for (const output of result.outputs) files.set(`/${basename(output.path)}`, await output.text());
  return files;
}

const ISOLATION_HEADERS = {
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'require-corp',
  'cross-origin-resource-policy': 'same-origin',
};

const PAGE =
  '<!doctype html><meta charset="utf-8"><script type="module" src="/voice-replay-page.js"></script>';

/** Abbreviations scored as the words they are spoken as. */
const SPOKEN = new Map([
  ['mr', 'mister'],
  ['mrs', 'missus'],
  ['dr', 'doctor'],
]);

function normalise(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[-–—]/g, ' ')
    .replace(/[^a-z0-9' ]/g, ' ')
    .split(/\s+/)
    .map((word) => word.replace(/^'+|'+$/g, ''))
    .filter((word) => word.length > 0)
    .map((word) => SPOKEN.get(word) ?? word);
}

function editDistance(reference: readonly string[], hypothesis: readonly string[]): number {
  let previous = Array.from({ length: hypothesis.length + 1 }, (_, index) => index);
  for (let row = 1; row <= reference.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= hypothesis.length; column += 1) {
      const substitution =
        (previous[column - 1] ?? 0) + (reference[row - 1] === hypothesis[column - 1] ? 0 : 1);
      current.push(
        Math.min(substitution, (previous[column] ?? 0) + 1, (current[column - 1] ?? 0) + 1),
      );
    }
    previous = current;
  }
  return previous[hypothesis.length] ?? 0;
}

function percentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)] ?? Number.NaN;
}

function report(
  model: string,
  result: ReplayModelResult,
  references: ReadonlyMap<string, { readonly reference: string }>,
) {
  let errors = 0;
  let words = 0;
  const worst: { id: string; wer: number; text: string; reference: string }[] = [];
  for (const clip of result.clips) {
    const reference = normalise(references.get(clip.id)?.reference ?? '');
    const distance = editDistance(reference, normalise(clip.text));
    errors += distance;
    words += reference.length;
    worst.push({
      id: clip.id,
      wer: reference.length === 0 ? 0 : distance / reference.length,
      text: clip.text,
      reference: references.get(clip.id)?.reference ?? '',
    });
  }
  worst.sort((left, right) => right.wer - left.wer);
  const latency = result.clips.map((clip: ReplayClipResult) => clip.releaseToFinalMs);
  const firstText = result.clips.flatMap((clip) =>
    clip.releaseToFirstTextMs === null ? [] : [clip.releaseToFirstTextMs],
  );
  const shares = result.clips.map((clip) => clip.fixedShare);
  const gaps = result.clips.flatMap((clip) => clip.partialGapsMs);
  const first = result.clips.flatMap((clip) =>
    clip.firstPartialMs === null ? [] : [clip.firstPartialMs],
  );
  const summary = {
    model: basename(model),
    failure: result.failure,
    clips: result.clips.length,
    wer: words === 0 ? Number.NaN : errors / words,
    loadMs: Math.round(result.loadMs),
    releaseToFinalMs: {
      p50: Math.round(percentile(latency, 0.5)),
      p95: Math.round(percentile(latency, 0.95)),
      max: Math.round(Math.max(...latency)),
    },
    releaseToFirstTextMs: {
      p50: Math.round(percentile(firstText, 0.5)),
      p95: Math.round(percentile(firstText, 0.95)),
    },
    /** Mean share of each transcript inserted by the commit itself. */
    fixedShare: shares.reduce((sum, share) => sum + share, 0) / Math.max(1, shares.length),
    partialGapMs: {
      p50: Math.round(percentile(gaps, 0.5)),
      p95: Math.round(percentile(gaps, 0.95)),
    },
    firstPartialMs: { p50: Math.round(percentile(first, 0.5)) },
    worst: worst.slice(0, 3),
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  return { ...summary, results: result.clips };
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  if (!existsSync(join(PKG, 'whisper-wasm.wasm'))) {
    throw new Error('whisper-wasm is not built: bun run build:wasm');
  }
  const corpus = await loadCorpus(options.corpus, options.limit);
  const bundles = await bundle();
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      const headers = (type: string) => ({ ...ISOLATION_HEADERS, 'content-type': type });
      if (path === '/') return new Response(PAGE, { headers: headers('text/html') });
      const script = bundles.get(path);
      if (script !== undefined)
        return new Response(script, { headers: headers('text/javascript') });
      if (VOICE_MODULE_FILES.has(path)) {
        const type = path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript';
        return new Response(Bun.file(join(PKG, path.slice(1))), { headers: headers(type) });
      }
      if (path.startsWith('/clips/')) {
        const clip = corpus.get(decodeURIComponent(path.slice('/clips/'.length)));
        if (clip !== undefined) {
          return new Response(clip.pcm, { headers: headers('application/octet-stream') });
        }
      }
      if (path === '/models/vad') {
        return new Response(Bun.file(options.vadModel), {
          headers: headers('application/octet-stream'),
        });
      }
      const model = /^\/models\/(\d+)$/.exec(path);
      const modelPath = model?.[1] === undefined ? undefined : options.models[Number(model[1])];
      if (modelPath !== undefined) {
        return new Response(Bun.file(modelPath), { headers: headers('application/octet-stream') });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const browser = await chromium.launch({
    args: ['--autoplay-policy=no-user-gesture-required'],
    executablePath: options.chromium,
  });
  const reports: ReturnType<typeof report>[] = [];
  try {
    for (const [index, model] of options.models.entries()) {
      // A context per candidate: its own OPFS, so no candidate reads or
      // overwrites another's files.
      const context = await browser.newContext();
      const page = await context.newPage();
      page.on('pageerror', (error) => process.stderr.write(`page error: ${error.message}\n`));
      await page.goto(`http://localhost:${server.port}/`);
      await page.waitForFunction(() => 'runReplay' in globalThis);
      const config: ReplayConfig = {
        modelUrl: `/models/${index}`,
        tier: options.tier,
        vadModelUrl: '/models/vad',
        clips: [...corpus.keys()],
        settings: {
          finalThreads: options.finalThreads,
          partialThreads: options.partialThreads,
          finalBeamSize: options.beam,
        },
        mode: options.mode,
        vocabulary: options.vocabulary,
        releaseTailMs: options.releaseTailMs,
      };
      const result = await page.evaluate((replay) => window.runReplay(replay), config);
      await context.close();
      reports.push(report(model, result, corpus));
    }
  } finally {
    await browser.close();
    await server.stop(true);
  }
  if (options.out !== null) writeFileSync(options.out, `${JSON.stringify(reports, null, 2)}\n`);
}

if (import.meta.main) await main();
