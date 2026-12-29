import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { VOICE_MODELS } from '@merkur/whisper-wasm/model';
import { voiceNotice } from '@merkur/whisper-wasm/notice';

describe('the voice notice', () => {
  test('names every model file the app serves', () => {
    const notice = voiceNotice();
    expect(VOICE_MODELS.filter((model) => !notice.includes(model.file))).toEqual([]);
  });

  test("carries NVIDIA's attribution line and the whole agreement", () => {
    const agreement = readFileSync(
      new URL('../packages/whisper-wasm/LICENSE-nemotron', import.meta.url),
      'utf8',
    );
    const notice = voiceNotice();
    expect(notice).toContain(
      '\nLicensed by NVIDIA Corporation under the NVIDIA Open Model License\n',
    );
    expect(notice).toContain(agreement.trim());
  });
});
