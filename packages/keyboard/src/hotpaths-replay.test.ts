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
  '320.5/alpha/false': 'dba029bbf584d68c436e01cb61df731290fe362bc63139857a10097fdfb8e50a',
  '320.5/alpha/true': 'b96f4c8a9d16b6913287affd1976aa820ee2da4963447d485a2288261575f2d6',
  '320.5/numbers/false': '00befdffef8f8ac8673180afc87d5bbc2d7a143f30201c75134664ce79a473e2',
  '320.5/numbers/true': '2617d4c2dda72a83bb32234e018ef74163026cd10b66b1e4847d39ac9052897a',
  '320.5/symbols/false': '4910c9129a340393b3d319eed0578749220ff3e5b070b4e30aa2bbb8d28ea635',
  '320.5/symbols/true': 'e3dfe64235235c5fb28f486403b9e368eadbe9c5d7a089bc7f5ea87150694a4a',
  '320.5/pc/false': '326d465e7809e014745384e994c2ef85f84e76f1a519eefc44cbb5700552b2ed',
  '320.5/pc/true': '17fdbb645f3826199ee2c42a44440e262a23502416f61cf3e40c1f60c30bbbd6',
  '402/alpha/false': '217cd41e3411c22c9c2f2163322e5e1895aa4c0c763e6fdee63ac80e30e9303f',
  '402/alpha/true': 'd6177c695f73a045f3576ef8e7e0cc75bb3b07c64dac00c82335f279f3c94724',
  '402/numbers/false': 'edc7dc5dc3e6deaefc61a88e676685b0988d38f29a12273e8410ed4f83785934',
  '402/numbers/true': 'e39de0e11fdd6c770402a837b948bccd1ad43f16b09f8f8584201f091e6d58c2',
  '402/symbols/false': 'df0ccf3877f29c30249d67c20ac364e25617d898b2ff164056dcaa4b0bf88862',
  '402/symbols/true': 'f4d89b13c80e3c66c9a3af252f07cb83a065080bd679eb096c105229c6db2b7c',
  '402/pc/false': 'fcbc2b44b66568ee3c2dc1d7157a3efa86c33e99d509a9427b110c916adf8b90',
  '402/pc/true': 'a9f40ba556ab2088f516d230f384d32838fa75906ef721372faf620ab6f50b8a',
  '844/alpha/false': '67791289312d1881049886c349cbb307c027d191254d5caaf03e1d38f32d6619',
  '844/alpha/true': '676a1641c22a9df97480a062034955427c84de7a43d8d906438c142953a47466',
  '844/numbers/false': 'd2b386950268f52fa04f683897a7d4a694f564ed2f5ffccbb9e3b792a35b5fbd',
  '844/numbers/true': '0f1f74f099c0f1a3618c66047defeeeb43c4499ed273864ca780d7278b07473e',
  '844/symbols/false': '972f33a7d996fc8fa07db90ed71145e12b59ca5a7d30b9621cf1511d656d3aec',
  '844/symbols/true': '4ca5dbd5d5ec32ce7e4f813bce20e12937034d320f2c9a97816a061ba1ca25e5',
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
