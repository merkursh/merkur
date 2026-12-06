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
  '320.5/alpha/false': '62f3e97a2f2d02c7e4cfa3b08574d90672264837ace4d1bc098a6a9f6c74c90a',
  '320.5/alpha/true': '29a153fe4ff739988064fa6d571d14f91e20fdb9f43c8d448fa6ed28138828c7',
  '320.5/numbers/false': '019a653771f6e53a546d647cab9afccf7a11533520fbc36a9bc65b53779d283a',
  '320.5/numbers/true': 'faf1f31139c605b8b5c08cddb05321c3dd1e8ac3dc8e14fc6305a2f80c67b1b4',
  '320.5/symbols/false': '3be288725055fd8137f781195c6501b47d9f8371fb4e8fc868bdea9b7a1f6a2b',
  '320.5/symbols/true': '686c40304764c1c2781d29be5d1ba4556b7c0ab4c58e09b2e4615f3a34e5797a',
  '320.5/pc/false': '326d465e7809e014745384e994c2ef85f84e76f1a519eefc44cbb5700552b2ed',
  '320.5/pc/true': '17fdbb645f3826199ee2c42a44440e262a23502416f61cf3e40c1f60c30bbbd6',
  '402/alpha/false': '535c60410cb88ed757bf817f86bde52b1bcfe0f77c9b6c8562e78be569c45cd5',
  '402/alpha/true': 'a5c9717bbdd8d6bbb769f219dab79b8e36a07c01a31389671f081c42394fe5dc',
  '402/numbers/false': '5a25984ebe00a52da16e3c04e850d497c930333d1ff6e86bfac57f5b950752c2',
  '402/numbers/true': '157f9ca8d3574e315fc8e84788b0e829a952a7e8bf7f1acc63a0c9e711fca66e',
  '402/symbols/false': '17c5e111770d4b7551cc2c15d6fe3c3bfe193f7f7b23e7a5c443b04c727c91c3',
  '402/symbols/true': 'dc3bcdb4f6e60512ff93b63f9520de9662b5de423c7a9297d4e89bc3ad73fe0c',
  '402/pc/false': 'fcbc2b44b66568ee3c2dc1d7157a3efa86c33e99d509a9427b110c916adf8b90',
  '402/pc/true': 'a9f40ba556ab2088f516d230f384d32838fa75906ef721372faf620ab6f50b8a',
  '844/alpha/false': 'ec3c0276fa47230fc049b0fda93d364712603e587dcb19275900a592ad00be20',
  '844/alpha/true': '5993c5ec4ea7fb9c7ba8a8af8f0f0e3f071e42f8718d919e1ac15d0f42c2a96e',
  '844/numbers/false': '9507c2b6c1d7f747ab4df53019243dadd8dd356099d2d1e8710ef3bbb9dc093e',
  '844/numbers/true': '23aae724e2a1048d423180e5d351b975087bce69d84660ac6791d78b1433abc3',
  '844/symbols/false': '54f3a72d80e6c18d96e88b6f882b195b853caaf2bdbed44e5aa277f0209b9d1b',
  '844/symbols/true': '368558e264aa7b2a0898ead98cc34fad2125cd8b61f06ef62bee84535cfcf968',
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
