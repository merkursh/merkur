/**
 * The notice that goes with voice input wherever it is served: who made each model and the
 * recogniser, and the licence each comes under, in full. The web app's build and its dev server
 * have it at `VOICE_NOTICE_PATH`, beside the models. NVIDIA's agreement asks for its attribution
 * line in a notice file and a copy of the agreement with the model (section 3.1).
 */
import { readFileSync } from 'node:fs';
import { VOICE_RECOGNISERS, VOICE_VAD_MODEL, type VoiceModel } from './model';

interface NoticeEntry {
  readonly title: string;
  readonly source: string;
  /** The files served of it, each as its author published it. */
  readonly models: readonly VoiceModel[];
  readonly attribution: string;
  readonly licences: readonly URL[];
}

const ENTRIES: readonly NoticeEntry[] = [
  {
    title: 'Nemotron speech streaming en 0.6b (the Large size)',
    source: 'https://huggingface.co/nvidia/nemotron-speech-streaming-en-0.6b',
    models: [VOICE_RECOGNISERS.large],
    attribution: 'Licensed by NVIDIA Corporation under the NVIDIA Open Model License',
    licences: [new URL('../LICENSE-nemotron', import.meta.url)],
  },
  {
    title: 'whisper-acft base.en and small.en (the Small and Medium sizes)',
    source: 'https://github.com/futo-org/whisper-acft',
    models: [VOICE_RECOGNISERS.small, VOICE_RECOGNISERS.medium],
    attribution:
      "By FUTO, under the Apache License 2.0; fine-tuned from OpenAI's Whisper\n" +
      '(https://github.com/openai/whisper), under the MIT License',
    licences: [
      new URL('../LICENSE-whisper-acft', import.meta.url),
      new URL('../LICENSE-whisper', import.meta.url),
    ],
  },
  {
    title: 'Silero VAD (the speech gate of every size)',
    source: 'https://github.com/snakers4/silero-vad',
    models: [VOICE_VAD_MODEL],
    attribution: "By the Silero Team, under the MIT License; in ggml-org's conversion",
    licences: [new URL('../LICENSE-silero-vad', import.meta.url)],
  },
  {
    title: 'whisper.cpp and ggml (compiled into the recogniser)',
    source: 'https://github.com/ggml-org/whisper.cpp',
    models: [],
    attribution: 'By the ggml authors, under the MIT License',
    licences: [new URL('../LICENSE-whisper.cpp', import.meta.url)],
  },
];

const RULE = '='.repeat(80);

function entryText(entry: NoticeEntry): string {
  return [
    RULE,
    entry.title,
    entry.source,
    ...entry.models.map((model) => `File: ${model.file}`),
    '',
    entry.attribution,
    RULE,
    '',
    entry.licences.map((licence) => readFileSync(licence, 'utf8').trim()).join(`\n\n${RULE}\n\n`),
    '',
  ].join('\n');
}

export function voiceNotice(): string {
  return [
    'Notice',
    '',
    "Merkur's voice input runs on your device with the models and the software below.",
    '',
    ...ENTRIES.map(entryText),
  ].join('\n');
}
