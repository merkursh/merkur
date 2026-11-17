import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * `check:ui`: the mechanical half of the UI contract (`.claude/rules/frontend.md`,
 * `.claude/skills/premium-ui/INTERACTION.md`).
 *
 * Each rule is a defect that reached the app more than once while the rule was
 * written down in prose: a control disabled under its own focus, text cut off
 * with no way to read it, a composite widget that is one Tab stop per item, a
 * `title` standing in for a tooltip, a hover state that sticks on a phone. A
 * place that is right to differ says why where it differs, with a comment
 * `ui-allow <rule>: <reason>` inside the element's opening tag or on the two
 * lines above it, so the exception is reviewed with the code it excuses.
 *
 * It reads JSX opening tags and CSS blocks with a small scanner rather than a
 * compiler: the rules are about attributes and selectors, and a scanner keeps
 * the check fast and dependency-free.
 */

const ROOT = path.resolve(import.meta.dir, '..');

export type UiRule = 'disabled' | 'truncate' | 'composite' | 'title' | 'live-region' | 'hover';

export interface UiViolation {
  readonly file: string;
  readonly line: number;
  readonly rule: UiRule;
  readonly message: string;
}

/** Shortcuts whose expansion clips text; kept in step with `apps/web/uno.config.ts`. */
const CLIPPING_SHORTCUTS = new Set(['row-name', 'row-meta']);
const CLIPPING_CLASS = /(?:^|[\s'"`{:(])(truncate|text-ellipsis|line-clamp-\d+)(?=$|[\s'"`}:)])/;
const COMPOSITE_ROLES = new Set([
  'tablist',
  'menu',
  'menubar',
  'radiogroup',
  'toolbar',
  'grid',
  'listbox',
]);

interface OpeningTag {
  readonly name: string;
  /** The tag's source from `<` to the closing `>` (exclusive of children). */
  readonly text: string;
  readonly offset: number;
}

/**
 * JSX opening tags in a TSX source, by scanning: `<Name` followed by its
 * attributes up to the `>` or `/>` that closes it at brace depth zero, skipping
 * strings, template literals and comments inside attribute expressions.
 */
export function openingTags(source: string): OpeningTag[] {
  const tags: OpeningTag[] = [];
  const tagStart = /<([A-Za-z][\w.]*)(?=[\s/>])/g;
  for (let match = tagStart.exec(source); match !== null; match = tagStart.exec(source)) {
    const start = match.index;
    const name = match[1] ?? '';
    // `a < b` and generics: an opening tag is preceded by a JSX position.
    const before = source.slice(Math.max(0, start - 2), start).trimEnd();
    const prev = before.at(-1) ?? '';
    if (/[\w)\]]/.test(prev)) continue;
    let depth = 0;
    let index = start + match[0].length;
    let end = -1;
    while (index < source.length) {
      const char = source[index];
      if (char === '"' || char === "'" || char === '`') {
        index = skipString(source, index);
        continue;
      }
      if (char === '/' && source[index + 1] === '/' && depth > 0) {
        index = source.indexOf('\n', index);
        if (index < 0) break;
        continue;
      }
      if (char === '/' && source[index + 1] === '*') {
        const close = source.indexOf('*/', index + 2);
        index = close < 0 ? source.length : close + 2;
        continue;
      }
      if (char === '/' && source[index + 1] === '/' && depth === 0) {
        // A line comment between attributes.
        index = source.indexOf('\n', index);
        if (index < 0) break;
        continue;
      }
      if (char === '{') depth += 1;
      else if (char === '}') depth -= 1;
      else if (char === '>' && depth === 0) {
        end = index + 1;
        break;
      }
      index += 1;
    }
    if (end < 0) continue;
    tags.push({ name, text: source.slice(start, end), offset: start });
  }
  return tags;
}

function skipString(source: string, start: number): number {
  const quote = source[start];
  let index = start + 1;
  while (index < source.length) {
    const char = source[index];
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (quote === '`' && char === '$' && source[index + 1] === '{') {
      let depth = 1;
      index += 2;
      while (index < source.length && depth > 0) {
        const inner = source[index];
        if (inner === '"' || inner === "'" || inner === '`') {
          index = skipString(source, index);
          continue;
        }
        if (inner === '{') depth += 1;
        else if (inner === '}') depth -= 1;
        index += 1;
      }
      continue;
    }
    if (char === quote) return index + 1;
    index += 1;
  }
  return index;
}

function lineOf(source: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index += 1) if (source[index] === '\n') line += 1;
  return line;
}

/** Whether the tag, or the two lines above it, carry `ui-allow <rule>: <reason>`. */
function allowed(source: string, tag: OpeningTag, rule: UiRule): boolean {
  const marker = new RegExp(`ui-allow ${rule}:\\s*\\S`);
  if (marker.test(tag.text)) return true;
  const lineStart = source.lastIndexOf('\n', tag.offset - 1);
  let from = lineStart;
  for (let count = 0; count < 2 && from > 0; count += 1) from = source.lastIndexOf('\n', from - 1);
  return marker.test(source.slice(Math.max(0, from), tag.offset));
}

/** The value of `name=` in a tag: a quoted string or the source of a `{…}` expression. */
function attribute(tag: OpeningTag, name: string): string | null {
  const pattern = new RegExp(`[\\s{]${name}=`);
  const match = pattern.exec(tag.text);
  if (match === null) return null;
  let index = match.index + match[0].length;
  const first = tag.text[index];
  if (first === '"' || first === "'") {
    const end = skipString(tag.text, index);
    return tag.text.slice(index + 1, end - 1);
  }
  if (first !== '{') return '';
  let depth = 0;
  const start = index;
  while (index < tag.text.length) {
    const char = tag.text[index];
    if (char === '"' || char === "'" || char === '`') {
      index = skipString(tag.text, index);
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return tag.text.slice(start + 1, index);
    }
    index += 1;
  }
  return tag.text.slice(start + 1);
}

function classText(tag: OpeningTag): string {
  return [attribute(tag, 'class'), attribute(tag, 'classList')].filter(Boolean).join(' ');
}

function clips(tag: OpeningTag): boolean {
  const classes = classText(tag);
  if (classes.length === 0) return false;
  if (CLIPPING_CLASS.test(classes)) return true;
  return [...CLIPPING_SHORTCUTS].some((shortcut) =>
    new RegExp(`(?:^|[\\s'"\`{])${shortcut}(?=$|[\\s'"\`}])`).test(classes),
  );
}

/** Violations in one TSX source of the web app. */
export function findTsxViolations(file: string, source: string): UiViolation[] {
  const violations: UiViolation[] = [];
  const report = (tag: OpeningTag, rule: UiRule, message: string): void => {
    if (allowed(source, tag, rule)) return;
    violations.push({ file, line: lineOf(source, tag.offset), rule, message });
  };

  for (const tag of openingTags(source)) {
    if (tag.name === 'button' && attribute(tag, 'disabled') !== null) {
      report(
        tag,
        'disabled',
        'native `disabled` on a button drops focus to the body and hides it from the keyboard: ' +
          'busy is aria-busy + aria-disabled, unavailable is aria-disabled + a reason in aria-describedby',
      );
    }
    if (clips(tag)) {
      const ref = attribute(tag, 'ref') ?? '';
      if (!/truncatedTooltip|\.watch\b/.test(ref)) {
        report(
          tag,
          'truncate',
          'text that can be cut off needs a way to read it whole: `truncatedTooltip` on it, or ' +
            '`createClipWatch` with the tooltip on its focusable anchor',
        );
      }
    }
    const role = attribute(tag, 'role');
    if (role !== null && COMPOSITE_ROLES.has(role)) {
      const ref = attribute(tag, 'ref') ?? '';
      if (!ref.includes('rovingFocus')) {
        report(
          tag,
          'composite',
          `role="${role}" is one Tab stop with arrow keys: \`ref={rovingFocus(…)}\` ` +
            '(or aria-activedescendant on the element that keeps focus)',
        );
      }
    }
    if (/^[a-z]/.test(tag.name) && tag.name !== 'svg' && attribute(tag, 'title') !== null) {
      report(
        tag,
        'title',
        '`title` waits a second, never shows on touch and duplicates names: use `tooltip()`',
      );
    }
    if (attribute(tag, 'role') === 'alert' && attribute(tag, 'aria-live') !== null) {
      report(
        tag,
        'live-region',
        'role="alert" is assertive already; a second aria-live contradicts it',
      );
    }
  }
  return violations;
}

/**
 * `:hover` rules outside a `@media (hover: hover)` block in a stylesheet. Touch
 * has no hover, so WebKit and Blink fake one that sticks after a tap.
 */
export function findHoverViolations(file: string, css: string, lineOffset = 0): UiViolation[] {
  const violations: UiViolation[] = [];
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '));
  const stack: boolean[] = [];
  let preludeStart = 0;
  for (let index = 0; index < stripped.length; index += 1) {
    const char = stripped[index];
    if (char === '{') {
      const prelude = stripped.slice(preludeStart, index).trim();
      const gated = /@media[^{]*hover\s*:\s*hover/.test(prelude);
      const inherited = stack.some(Boolean);
      if (!prelude.startsWith('@') && prelude.includes(':hover') && !inherited) {
        if (!/ui-allow hover:\s*\S/.test(css.slice(Math.max(0, preludeStart - 200), index))) {
          violations.push({
            file,
            line:
              lineOffset +
              lineOf(
                stripped,
                preludeStart + Math.max(0, stripped.slice(preludeStart, index).search(/\S/)),
              ),
            rule: 'hover',
            message: `\`${prelude.replace(/\s+/g, ' ')}\` is not inside @media (hover: hover) and (pointer: fine)`,
          });
        }
      }
      stack.push(gated);
      preludeStart = index + 1;
    } else if (char === '}') {
      stack.pop();
      preludeStart = index + 1;
    } else if (char === ';') {
      preludeStart = index + 1;
    }
  }
  return violations;
}

function walk(directory: string, extensions: readonly string[], out: string[] = []): string[] {
  for (const entry of readdirSync(directory)) {
    if (entry === 'node_modules' || entry === 'dist' || entry.startsWith('.')) continue;
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) walk(full, extensions, out);
    else if (extensions.some((extension) => entry.endsWith(extension))) out.push(full);
  }
  return out;
}

function relative(file: string): string {
  return path.relative(ROOT, file).split(path.sep).join('/');
}

/** Whether a repo-relative path is one the contract covers, and how to read it. */
export function uiFileKind(file: string): 'tsx' | 'css' | null {
  if (file.startsWith('apps/web/src/') && file.endsWith('.tsx') && !file.endsWith('.test.tsx')) {
    return 'tsx';
  }
  // The web app's global CSS lives in template strings of its UnoCSS config.
  if (file === 'apps/web/uno.config.ts') return 'css';
  if (file.startsWith('apps/site/src/') && file.endsWith('.css')) return 'css';
  return null;
}

/** Violations in the given sources: repo-relative path to content. */
export function findViolationsIn(sources: ReadonlyMap<string, string>): UiViolation[] {
  const violations: UiViolation[] = [];
  for (const [file, source] of sources) {
    const kind = uiFileKind(file);
    if (kind === 'tsx') violations.push(...findTsxViolations(file, source));
    else if (kind === 'css') violations.push(...findHoverViolations(file, source));
  }
  return violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

/** Every covered file in the working tree. */
function workingTreeSources(): Map<string, string> {
  const files = [
    ...walk(path.join(ROOT, 'apps/web/src'), ['.tsx']),
    path.join(ROOT, 'apps/web/uno.config.ts'),
    ...walk(path.join(ROOT, 'apps/site/src'), ['.css']),
  ];
  const sources = new Map<string, string>();
  for (const file of files) {
    const name = relative(file);
    if (uiFileKind(name) !== null) sources.set(name, readFileSync(file, 'utf8'));
  }
  return sources;
}

/**
 * The covered files a commit carries, as the index holds them: the pre-commit
 * hook holds a commit to its own bytes, never to another session's unstaged
 * work in a shared checkout.
 */
function stagedSources(): Map<string, string> {
  const listed = Bun.spawnSync(
    ['git', 'diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'],
    { cwd: ROOT, stdout: 'pipe' },
  );
  const sources = new Map<string, string>();
  for (const file of listed.stdout.toString().split('\0')) {
    if (file === '' || uiFileKind(file) === null) continue;
    const blob = Bun.spawnSync(['git', 'show', `:${file}`], { cwd: ROOT, stdout: 'pipe' });
    sources.set(file, blob.stdout.toString());
  }
  return sources;
}

/** The named files from the working tree (the Stop hook's edited files). */
function namedSources(files: readonly string[]): Map<string, string> {
  const sources = new Map<string, string>();
  for (const file of files) {
    const name = relative(path.resolve(ROOT, file));
    // A file deleted since it was edited has nothing to hold to the contract.
    if (uiFileKind(name) === null || !existsSync(path.join(ROOT, name))) continue;
    sources.set(name, readFileSync(path.join(ROOT, name), 'utf8'));
  }
  return sources;
}

export function findUiViolations(): UiViolation[] {
  return findViolationsIn(workingTreeSources());
}

if (import.meta.main) {
  // `--staged`: the index (pre-commit). File arguments: just those (the Stop
  // hook). Nothing: the whole working tree (the Bazel gate and `bun run check:ui`).
  const args = process.argv.slice(2);
  const violations = args.includes('--staged')
    ? findViolationsIn(stagedSources())
    : args.length > 0
      ? findViolationsIn(namedSources(args))
      : findUiViolations();
  if (violations.length === 0) {
    process.stdout.write('ui contract: pass\n');
  } else {
    process.stderr.write(
      `${violations
        .map(
          (violation) =>
            `${violation.file}:${violation.line}: [${violation.rule}] ${violation.message}`,
        )
        .join('\n')}\n\n${violations.length} violation(s). Fix them, or say why at the spot with ` +
        '`ui-allow <rule>: <reason>`.\n',
    );
    process.exitCode = 1;
  }
}
