/**
 * The model files on disk, for what serves them at `voiceModelPath`: the dev server, and the
 * builds that install them beside the web app. Bazel downloads each at its pin; nothing here
 * does. `bun run build:wasm` puts them in the package's untracked `models` directory.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { VOICE_MODELS, type VoiceModel, voiceModelPath } from './model';

/** `model`'s file in `directory`, held to its SHA-256. */
export function verifiedVoiceModel(directory: string, model: VoiceModel): string {
  const file = path.join(directory, model.file);
  if (!existsSync(file)) {
    throw new Error(`voice model ${model.file} is not in ${directory}: run bun run build:wasm`);
  }
  const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
  if (digest !== model.sha256) {
    throw new Error(`voice model digest mismatch: got ${digest}, pinned ${model.sha256}`);
  }
  return file;
}

/** Copies every model from `directory` to where a server of the web app in `web` finds it. */
export function installVoiceModels(directory: string, web: string): void {
  for (const model of VOICE_MODELS) {
    const target = path.join(web, voiceModelPath(model));
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(verifiedVoiceModel(directory, model), target);
  }
}
