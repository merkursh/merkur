import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { createKeyboardEngine, type KeyboardEngine } from './engine';
import {
  CUPERTINO_LANDSCAPE_PROFILE,
  CUPERTINO_PORTRAIT_PROFILE,
  hitTestKeyboard,
  keyboardHitAtlasOffset,
  solveKeyboardGeometry,
} from './geometry';
import { TERMINAL_US_LAYOUT } from './layouts/terminal-us';
import { createKeyboardOffsetModel } from './offset-model';
import { classifyKeyboardTouch, createKeyboardSpatialPrior } from './touch-model';
import type { KeyboardTouchTrace, ResolvedKeyboardKey } from './types';

// Each digest covers every decision, spatial winner, learning acceptance,
// intermediate covariance/coefficient/residual snapshot and applied centre, in
// the order the engine emits them: a release-decided contact's trace follows
// its commit.
const expected: Record<string, string> = {
  '320.5/alpha/false': '17eab62a0f947256d9977ff740ae19a004d5830193cbad8389bfd72288489471',
  '320.5/alpha/true': 'ea8f827572042c0c3a4d482c1735e2693ed77f1280d7a44fd1fe34b5b3cf1c6a',
  '320.5/numbers/false': '4ced314173faaac752f65f802398f8e4bf90fc7cef02d08f6c7defb79a0bdab7',
  '320.5/numbers/true': '91f74db82c1d3098ef9ba404faeaedbec36c9a4cd7ed0dc7609840c6fff81747',
  '320.5/symbols/false': '57055260c0352915744b1a964b365b7f0c0cd9c9cccdf7df70189e391926e6e8',
  '320.5/symbols/true': 'bd486a46513858e710ea06454ce1824731286898bacc43f700cc9ec227a345f2',
  '320.5/pc/false': '326d465e7809e014745384e994c2ef85f84e76f1a519eefc44cbb5700552b2ed',
  '320.5/pc/true': '17fdbb645f3826199ee2c42a44440e262a23502416f61cf3e40c1f60c30bbbd6',
  '402/alpha/false': '2c134cee90da0c8f576aa0b1f8e21b43c5e90c324cd62852c20cf05413b09cbc',
  '402/alpha/true': 'ce43190933d74a4c603c64cb147b9a1911f588b1d49bfaddfbdd67d640ffdb9b',
  '402/numbers/false': '66d92010e85b432d599e9fbdb15417bd892d54d0cd181637c672c3289ed3ee15',
  '402/numbers/true': '30bdb4d6d65bacbb28c8e835df356452cb2ea3339809fbeea46e2ca69bad007f',
  '402/symbols/false': '0bc179aed9abd1776b31f88bb7d38a629679eadfcb44d331d006d1db2df67637',
  '402/symbols/true': '35060b8b7333d5d884b2395786f5b8a6b70d184688ea90a4cc281f6f189cc01a',
  '402/pc/false': 'fcbc2b44b66568ee3c2dc1d7157a3efa86c33e99d509a9427b110c916adf8b90',
  '402/pc/true': 'a9f40ba556ab2088f516d230f384d32838fa75906ef721372faf620ab6f50b8a',
  '844/alpha/false': '2017a65a1f30f2570b23ecb21994217607ebc7bb989818cab353b55c6c403840',
  '844/alpha/true': 'bafa52844b9301ca610834a47de909a9f5c589013d7193aae6b7ab9e8d28f543',
  '844/numbers/false': 'df266d3f49f513c30f62d926ddd7b03bde374a0e9732e8f76e0a37df14e155e4',
  '844/numbers/true': '5010f444b3cbbd63b6db77fbfc17a8971560fa62e133dc062013411456e64783',
  '844/symbols/false': '2d1dae74e59c09044494db3cd0d5cf9978eaf9718a65a2e7efeb58a4e3b09ad4',
  '844/symbols/true': '90850ff65ae9f8c38e356651b3c9c5333f99855a75c61eaccccd291aa053358a',
  '844/pc/false': 'ea92d84aac227398ddf0b1a5c26d74aacb4d98e912dc89819a4996515afc5ae4',
  '844/pc/true': '94a5f8094acaa52621334288190fe08a78c2a7d7b33b9b0154c94ee7bf5d63de',
};

for (const width of [320.5, 402, 844]) {
  for (const layer of Object.keys(TERMINAL_US_LAYOUT.layers)) {
    for (const gripField of [false, true]) {
      const label = `${width}/${layer}/${gripField}`;
      test(`differential touch/learner replay ${label}`, () => {
        const profile = width > 500 ? CUPERTINO_LANDSCAPE_PROFILE : CUPERTINO_PORTRAIT_PROFILE;
        const geometry = solveKeyboardGeometry(TERMINAL_US_LAYOUT, layer, width, 2.75, profile);
        const base = createKeyboardSpatialPrior(geometry);
        // Exercise covariance cross terms as well as the diagonal spatial prior.
        for (const key of geometry.keys) {
          const xx = base.precisionXX[key.index] ?? 0;
          const yy = base.precisionYY[key.index] ?? 0;
          base.precisionXY[key.index] = Math.sqrt(xx * yy) * (key.index % 2 === 0 ? 0.4 : -0.4);
        }
        const model = createKeyboardOffsetModel({ gripField });
        const hash = createHash('sha256');
        const output = (value: unknown): void => {
          hash.update(JSON.stringify(value));
        };
        let state = 0x41c6ce57;
        const random = (): number => {
          state = (Math.imul(state, 1664525) + 1013904223) | 0;
          return (state >>> 0) / 0x1_0000_0000;
        };
        const spatial = new Int16Array(1);
        let applied = base;
        const finitePrior = Float64Array.from(geometry.keys, () => -random() * 8);
        const guardedPrior = finitePrior.slice();
        for (const key of geometry.keys) {
          if (key.definition.value?.length !== 1) guardedPrior[key.index] = Number.NaN;
        }
        const engine = createKeyboardEngine({
          geometry,
          profile,
          touchModel: applied,
          onCommit: output,
          onRawProvisional: (key, layerId, pointer) => output([key?.index, layerId, pointer]),
          onRawHoldEnd: (key, layerId, pointer, outcome) =>
            output([key.index, layerId, pointer, outcome]),
          onTouchTrace: output,
          onKeyStateChange: (key, active) => output([key, active]),
          timers: { set: () => 0, clear: () => {} },
        });
        function scoreSamples(
          key: ResolvedKeyboardKey,
          x: number,
          y: number,
          tx: number,
          ty: number,
          rx: number,
          ry: number,
          prior: Float64Array | null,
        ): void {
          const cx = key.rect.x + key.rect.width / 2;
          const cy = key.rect.y + key.rect.height / 2;
          for (const weight of [0, 0.1, 0.4, 1]) {
            output([
              hitTestKeyboard(geometry, x, y),
              keyboardHitAtlasOffset(geometry, x, y),
              classifyKeyboardTouch(
                geometry,
                applied,
                x,
                y,
                tx,
                ty,
                rx,
                ry,
                weight,
                prior,
                0.25,
                spatial,
              ),
              spatial[0],
            ]);
          }
          // Pin visual anchors, including their exact edge, and out-of-board samples.
          for (const ax of [cx, cx + key.rect.width * 0.25, -1, width, Number.NaN]) {
            output([
              hitTestKeyboard(geometry, ax, cy),
              keyboardHitAtlasOffset(geometry, ax, cy),
              classifyKeyboardTouch(
                geometry,
                applied,
                ax,
                cy,
                ax,
                cy,
                ax,
                cy,
                0,
                prior,
                20,
                spatial,
              ),
              spatial[0],
            ]);
          }
        }
        for (let index = 0; index < 1200; index += 1) {
          const key = geometry.keys[index % geometry.keys.length];
          if (key === undefined) throw new Error('empty replay geometry');
          const cx = key.rect.x + key.rect.width / 2;
          const cy = key.rect.y + key.rect.height / 2;
          const x = cx + (random() - 0.5) * key.rect.width * 1.6;
          const y = cy + (random() - 0.5) * key.rect.height * 1.6;
          const tx = x + (random() - 0.5) * 25;
          const ty = y + (random() - 0.5) * 25;
          const rx = tx + (random() - 0.5) * 75;
          const ry = ty + (random() - 0.5) * 75;
          const prior = index % 3 === 0 ? null : index % 3 === 1 ? finitePrior : guardedPrior;
          scoreSamples(key, x, y, tx, ty, rx, ry, prior);
          const trace: KeyboardTouchTrace = {
            predictedKey: index % 31 === 0 ? null : key.definition,
            layerId: index % 29 === 0 ? 'missing' : layer,
            pointerId: 1,
            downX: index % 37 === 0 ? Number.NaN : x,
            downY: y,
            trajectoryX: tx,
            trajectoryY: ty,
            releaseX: rx,
            releaseY: ry,
            durationMs: 84,
            sampleCount: 4,
            contactAtMs: index * 100,
            modelCenterX: cx,
            modelCenterY: cy,
            spatialKey: key.definition,
          };
          output(
            index % 7 === 0
              ? model.recordCorrection(
                  trace,
                  geometry,
                  index % 49 === 0 ? 'missing' : key.definition.id,
                )
              : model.record(trace, geometry),
          );
          if (index % 25 === 0) {
            applied = model.apply(geometry, base);
            output(model.snapshot());
            hash.update(new Uint8Array(applied.centerX.buffer));
            hash.update(new Uint8Array(applied.centerY.buffer));
            engine.updateTouchModel(applied);
          }
          engine.setKeyPrior(prior);
          replayEngineContact(engine, output, index, x, y, tx, ty, rx, ry);
          if (index === 499) model.restore(model.snapshot());
          if (index === 899) model.reset();
        }
        engine.destroy();
        output([model.snapshot(), model.learnedKeyCount(), model.fieldSampleCount()]);
        expect(hash.digest('hex')).toBe(expected[label] ?? '');
      });
    }
  }
}

function replayEngineContact(
  engine: KeyboardEngine,
  output: (value: unknown) => void,
  index: number,
  x: number,
  y: number,
  tx: number,
  ty: number,
  rx: number,
  ry: number,
): void {
  const time = index * 100;
  output(engine.beginPointerAt(1, x, y, time));
  // Two-thumb rollover in both release orders; lost-up and cancellation.
  if (index % 5 === 0) output(engine.beginPointerAt(2, tx, ty, time + 5));
  output(engine.movePointerAt(1, tx, ty, time + 40));
  if (index % 10 === 0) output(engine.endPointerAt(2, tx, ty, time + 50));
  if (index % 17 === 0) output(engine.cancelPointer(1));
  else if (index % 19 !== 0) output(engine.endPointerAt(1, rx, ry, time + 84));
  if (index % 10 === 5) output(engine.endPointerAt(2, tx, ty, time + 90));
}
