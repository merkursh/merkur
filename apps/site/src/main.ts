/**
 * The one module every page loads. It wires what the markup declares and does
 * nothing a page does not carry: the narrow header's menu, the Boxes waitlist,
 * the checkout page's Paddle checkout (`pay.ts`),
 * the security section's tabs, the copy buttons, questions that open when a
 * link points at them, and, once the page has loaded and painted, Rybbit's
 * script and everything that moves (`motion.ts`). A control works from here,
 * before anything moves; `motion.ts` only animates what it does.
 *
 * Analytics are declarative (`data-rybbit-event`), so nothing here calls Rybbit
 * and the page works the same with it blocked.
 */
import 'virtual:uno.css';
import './styles/base.css';

import { wireSecurityTabs } from './security-tabs';
import { initWaitlist } from './waitlist';

/** The Rybbit event a question's summary names while the question is closed. */
const FAQ_OPEN_EVENT = 'faq_open';

/**
 * Settles once the window has loaded and the page has painted its first
 * content, the browser's own `first-contentful-paint` entry, so nothing that
 * waits on it is part of what the first screen waited on.
 */
const firstPaint = new Promise<void>((resolve) => {
  if (!PerformanceObserver.supportedEntryTypes.includes('paint')) {
    throw new Error('site: this browser reports no paint timing');
  }
  const loaded = new Promise<void>((settle) => {
    if (document.readyState === 'complete') settle();
    else window.addEventListener('load', () => settle(), { once: true });
  });
  const painted = new Promise<void>((settle) => {
    new PerformanceObserver((list, observer) => {
      if (!list.getEntries().some((entry) => entry.name === 'first-contentful-paint')) return;
      observer.disconnect();
      settle();
    }).observe({ type: 'paint', buffered: true });
  });
  void Promise.all([loaded, painted]).then(() => resolve());
});

/**
 * Settles once a visitor is looking at the page. A browser that reads the
 * site's speculation rules (`server/site-server.ts`) renders a page before the
 * visit and says so in `document.prerendering`; `prerenderingchange` is the
 * visit itself. Every other browser shows a page as it loads it.
 */
const visited = new Promise<void>((resolve) => {
  const page: Document & { readonly prerendering?: boolean } = document;
  if (page.prerendering === true) {
    document.addEventListener('prerenderingchange', () => resolve(), { once: true });
  } else {
    resolve();
  }
});

/**
 * Rybbit's script, added once the page has loaded and painted, so it is never
 * part of the bytes a first paint waits on, and only once the page is visited:
 * a page rendered ahead of a click that never comes records no pageview. It
 * reads the site id from its own tag, and the page names it on
 * `<html data-rybbit-site>`.
 */
function loadAnalytics(): void {
  const siteId = document.documentElement.dataset.rybbitSite;
  if (siteId === undefined || siteId === '') {
    throw new Error('site: <html> names no data-rybbit-site');
  }
  const script = document.createElement('script');
  script.src = '/analytics/script.js';
  script.dataset.siteId = siteId;
  document.head.append(script);
}
/** The code points a face's `unicode-range` names, as `[first, last]` pairs. */
function codeRanges(range: string): [number, number][] {
  return range.split(',').map((part) => {
    const [first = '', last = first] = part.trim().replace(/^U\+/i, '').split('-');
    return [Number.parseInt(first, 16), Number.parseInt(last, 16)];
  });
}

/** Whether the page's text has a character in `range`, which is when the browser would fetch the face. */
function pageSets(range: string): boolean {
  const ranges = codeRanges(range);
  for (const character of document.body.textContent ?? '') {
    const point = character.codePointAt(0) ?? 0;
    if (ranges.some(([first, last]) => point >= first && point <= last)) return true;
  }
  return false;
}

/** Fetches the face `rule` declares and adds it to the page's fonts once its bytes are in. */
async function addFace(rule: CSSFontFaceRule): Promise<void> {
  const style = rule.style;
  const url = /url\(["']?([^"')]+)["']?\)/.exec(style.getPropertyValue('src'))?.[1];
  if (url === undefined) throw new Error('site: a mono face names no url');
  const response = await fetch(url);
  if (!response.ok) throw new Error(`site: ${url} answered ${response.status}`);
  // The CSSOM hands the family back quoted; a face is added under the bare name.
  const family = style.getPropertyValue('font-family').replace(/^(["'])(.*)\1$/, '$2');
  const face = new FontFace(family, await response.arrayBuffer(), {
    weight: style.getPropertyValue('font-weight') || 'normal',
    style: style.getPropertyValue('font-style') || 'normal',
    unicodeRange: style.getPropertyValue('unicode-range') || 'U+0-10FFFF',
  });
  document.fonts.add(await face.load());
}

/**
 * The mono faces, which the first paint set in their fallbacks (`uno.config.ts`),
 * switched on in one step once they have arrived. The stylesheet declares them
 * for a page without script only; here each is fetched by script and added to
 * the page's fonts, so no request the first paint could have waited on hangs
 * off the page. A face with a `unicode-range` is fetched only when the page
 * sets one of its characters, as the browser would.
 */
function loadMonoFaces(): void {
  const rules: CSSFontFaceRule[] = [];
  for (const sheet of document.styleSheets) {
    for (const rule of sheet.cssRules) {
      if (!(rule instanceof CSSMediaRule) || !rule.conditionText.includes('scripting: none')) {
        continue;
      }
      for (const inner of rule.cssRules) if (inner instanceof CSSFontFaceRule) rules.push(inner);
    }
  }
  if (rules.length === 0) throw new Error('site: the stylesheet declares no mono faces');
  const wanted = rules.filter((rule) => {
    const range = rule.style.getPropertyValue('unicode-range');
    return range === '' || pageSets(range);
  });
  void Promise.all(wanted.map(addFace)).then(() => {
    document.documentElement.dataset.faces = 'all';
  });
}
void firstPaint.then(() => {
  loadMonoFaces();
  void visited.then(loadAnalytics);
  void import('./motion').then(({ startMotion }) => startMotion());
});

// The checkout page's Paddle.js is fetched only there, once the page has painted.
const pay = document.querySelector<HTMLElement>('main[data-pay]');
if (pay !== null) {
  void firstPaint.then(async () => {
    const { openCheckout } = await import('./pay');
    await openCheckout(pay);
  });
}

for (const form of document.querySelectorAll<HTMLFormElement>('form[data-waitlist]')) {
  initWaitlist(form);
}

for (const root of document.querySelectorAll<HTMLElement>('[data-sec]')) wireSecurityTabs(root);

/**
 * The narrow header's menu is a popover (`src/parts/header.html`): the browser
 * opens and closes it. A link in it to a place on the same page moves the page
 * and leaves the document as it was, so the menu closes itself on the click.
 */
const menu = document.getElementById('site-menu');
if (menu === null) throw new Error('site: the header has no menu');
menu.addEventListener('click', (event) => {
  if (event.target instanceof Element && event.target.closest('a') !== null) menu.hidePopover();
});

/** How long a copy button says what happened, in ms. */
const COPY_SAID_MS = 1600;

/**
 * A copy button copies the text its parent marks `data-copy-text` and says
 * what happened twice: on its face, in a word that fits the room it keeps for
 * "Copied", and in the page's one copy status (`data-copy-status`), which a
 * screen reader announces. `copied` on the button is for `motion.ts`, which springs
 * its press; `data-copied` is for a button that changes colour while it says so
 * (`.mail-copy`).
 */
function wireCopy(button: HTMLButtonElement, status: HTMLElement): void {
  const source = button.parentElement?.querySelector('[data-copy-text]');
  if (source === null || source === undefined) {
    throw new Error('site: a copy button has no text beside it');
  }
  const label = button.textContent ?? '';
  let timer = 0;
  const say = (face: string, heard: string, copied: boolean): void => {
    button.textContent = face;
    button.toggleAttribute('data-copied', copied);
    status.textContent = heard;
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      button.textContent = label;
      delete button.dataset.copied;
      // Emptied, so the next copy is announced even with the same words.
      status.textContent = '';
    }, COPY_SAID_MS);
  };
  button.addEventListener('click', () => {
    navigator.clipboard.writeText(source.textContent ?? '').then(
      () => {
        say('Copied', 'Copied', true);
        button.dispatchEvent(new Event('copied'));
      },
      () => say('Failed', 'Copy failed', false),
    );
  });
}

const copyButtons = document.querySelectorAll<HTMLButtonElement>('button[data-copy]');
if (copyButtons.length > 0) {
  const status = document.querySelector<HTMLElement>('[data-copy-status]');
  if (status === null) throw new Error('site: a page with a copy button has no copy status');
  for (const button of copyButtons) wireCopy(button, status);
}

/**
 * Rybbit counts a click on any element that names an event. A summary is
 * clicked to close its question as well as to open it, so it names `faq_open`
 * only while its question is closed: `toggle` fires after the click, so the
 * click that opens is counted and the one that closes is not, and a question
 * the address opens sends nothing. The event says which question by its id.
 */
for (const question of document.querySelectorAll<HTMLDetailsElement>('details[data-question]')) {
  const summary = question.querySelector('summary');
  if (summary === null) throw new Error(`site: question ${question.id} has no summary`);
  summary.dataset.rybbitPropQuestion = question.id;
  const sync = (): void => {
    if (question.open) delete summary.dataset.rybbitEvent;
    else summary.dataset.rybbitEvent = FAQ_OPEN_EVENT;
  };
  question.addEventListener('toggle', sync);
  sync();
}

/** A question named by the address opens, so a link to it lands on its answer. */
function openQuestion(): void {
  const id = decodeURIComponent(location.hash.slice(1));
  const target = id === '' ? null : document.getElementById(id);
  if (target instanceof HTMLDetailsElement) target.open = true;
}
openQuestion();
window.addEventListener('hashchange', openQuestion);
