import { TERMINAL_MODE_PREDICTION_SAFE } from '@merkur/shared';

/**
 * What a finished dictation becomes on its way to the PTY.
 *
 * Two styles, chosen by the one real signal for "a shell's line editor is at
 * the cursor": the daemon's authenticated prompt-boundary grant
 * (`TERMINAL_MODE_PREDICTION_SAFE`, set only inside an `OSC 133;B` boundary and
 * cleared when a command starts). At a prompt the text is a command, sent as
 * one bracketed paste: the daemon strips every ESC from it and the shell
 * inserts it literally instead of running its key bindings. Anywhere else a
 * program owns the input (Claude Code, an editor, a REPL) and the text is
 * prose, sent as typed text: a bracketed paste would make some of those
 * programs fold a long dictation into a placeholder.
 */
export type DictationMode = 'command' | 'prose';

export function dictationMode(terminalMode: number): DictationMode {
  return (terminalMode & TERMINAL_MODE_PREDICTION_SAFE) !== 0 ? 'command' : 'prose';
}

/**
 * Whisper's own style follows the text it is conditioned on, so command mode
 * conditions it on shell commands: lowercase, no sentence punctuation. This is
 * the model's own mechanism, not a rewrite of what it heard. It is the last
 * thing in the prompt because whisper.cpp keeps a prompt's *tail* when it
 * exceeds the decoder's limit (`n_text_ctx / 2` tokens), so screen vocabulary
 * ahead of it is what gets cut, never the style.
 */
export const COMMAND_STYLE_PROMPT =
  'git status\ncd ~/src/merkur\nls -la\ngit commit -m "fix the build"\nnpm run dev\nssh devbox\n';

/**
 * The prompt for one utterance. Command mode adds the visible screen as
 * vocabulary (file names, branches, hosts the user is about to say) ahead of
 * the style examples. Prose mode is conditioned on nothing: Whisper's default
 * sentence style is what prose wants. Nothing here leaves the device; the
 * voice realm cannot open a connection.
 */
export function dictationPrompt(mode: DictationMode, screenText: string): string {
  if (mode === 'prose') return '';
  const vocabulary = sanitizeDictation(screenText);
  return vocabulary.length === 0 ? COMMAND_STYLE_PROMPT : `${vocabulary}\n${COMMAND_STYLE_PROMPT}`;
}

/**
 * Make a transcript safe to deliver as input, whichever record carries it.
 *
 * Speech never presses a key. Every C0 and C1 control (Enter, Tab, ESC and the
 * rest), DEL, the Unicode line and paragraph separators, and the bidirectional
 * overrides that can make a command read differently from what runs are
 * removed; whitespace among them becomes a single space, so a transcript is one
 * line whose only way to run is the user's own Return.
 */
export function sanitizeDictation(text: string): string {
  let out = '';
  let pendingSpace = false;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (isSpace(code)) {
      pendingSpace = out.length > 0;
      continue;
    }
    if (isRemoved(code)) continue;
    if (pendingSpace) out += ' ';
    pendingSpace = false;
    out += char;
  }
  return out;
}

function isSpace(code: number): boolean {
  return (
    code === 0x20 ||
    (code >= 0x09 && code <= 0x0d) ||
    code === 0x85 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

function isRemoved(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  );
}
