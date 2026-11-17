// Underline and target label for the link under a modifier-held pointer, or
// under a finger while the touch keyboard's Ctrl or Cmd is latched.
//
// The label shows the URL that will open, not the text on screen: an OSC 8 link
// is free to say one thing and point at another, and the moment of hover is the
// only place a person can see the difference before clicking. Pointer events
// pass straight through, so the layer never changes which gesture the grid gets.
//
// Both are drawn into one OffscreenCanvas laid over the grid, created once with
// the terminal. Output under a resting pointer re-resolves the link on every
// burst, and on this screen a text or element change while the terminal draws
// rebuilds Gecko's display list, which can publish an older terminal frame
// (docs/performance.md). An OffscreenCanvas commits to the compositor without
// that. The DOM keeps only attributes: the target and the span count, which
// change nothing on screen.

import { COLORS, MONO_STACK } from '@merkur/quicksilver/tokens';
import type { LinkHit } from './link-detection';

export interface LinkHoverGeometry {
  readonly cols: number;
  readonly rows: number;
  readonly charWidth: number;
  readonly charHeight: number;
}

/** A finger's contact point, relative to the grid's origin. */
export interface LinkHoverAnchor {
  readonly x: number;
  readonly y: number;
}

export interface LinkHoverLayer {
  readonly element: HTMLCanvasElement;
  /**
   * Underline the link and label it with its target. The label sits above the
   * link, or above `anchor` when a finger covers the link, and never extends
   * past the grid.
   */
  show(
    hit: LinkHit,
    geometry: LinkHoverGeometry,
    color: string,
    anchor: LinkHoverAnchor | null,
  ): void;
  hide(): void;
  isVisible(): boolean;
}

const LABEL_FONT_PX = 12;
const LABEL_LINE_PX = 16;
const LABEL_PAD_X = 6;
const LABEL_PAD_Y = 3;
const LABEL_RADIUS = 4;
const LABEL_MAX_CH = 60;
const LABEL_MAX_LINES = 3;
const LABEL_GAP_PX = 2;
/** Clearance between a fingertip's contact point and the label, so the finger never covers it. */
const FINGER_CLEARANCE_PX = 36;
const LABEL_FONT = `400 ${LABEL_FONT_PX}px ${MONO_STACK}`;
const ELLIPSIS = '…';
const URL_HEAD = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/iu;

/**
 * A URL cut to `budget` characters from its middle, keeping what identifies
 * it: the scheme and host it opens, and the last segment of its path. The
 * query goes before the segment does, and the path between them first of all.
 *
 * Exported for tests.
 */
export function middleEllipsis(url: string, budget: number): string {
  if (url.length <= budget) return url;
  if (budget <= 1) return ELLIPSIS;
  const head = URL_HEAD.exec(url)?.[0] ?? '';
  // No host to keep (`mailto:`), or one longer than the label: its start is
  // what can be shown.
  if (head.length === 0 || head.length + 2 > budget) {
    return `${url.slice(0, budget - 1)}${ELLIPSIS}`;
  }
  const queryAt = url.slice(head.length).search(/[?#]/u);
  const pathEnd = queryAt < 0 ? url.length : head.length + queryAt;
  const segmentAt = Math.max(head.length, url.lastIndexOf('/', pathEnd - 1));
  const segment = url.slice(segmentAt, pathEnd);
  // The last segment with its query, the path between cut out.
  const tail = url.slice(segmentAt);
  if (head.length + 1 + tail.length <= budget) {
    return `${url.slice(0, budget - 1 - tail.length)}${ELLIPSIS}${tail}`;
  }
  // The whole path, the query's end cut off.
  if (pathEnd < budget) return `${url.slice(0, budget - 1)}${ELLIPSIS}`;
  // The segment, both the path before it and the query after it cut.
  if (segment.length > 0 && head.length + 2 + segment.length <= budget) {
    return `${url.slice(0, budget - 2 - segment.length)}${ELLIPSIS}${segment}${ELLIPSIS}`;
  }
  return `${head}${ELLIPSIS}${url.slice(url.length - (budget - head.length - 1))}`;
}

/**
 * The label's lines: the whole target hard-wrapped at `perLine` characters
 * when it fits in `LABEL_MAX_LINES`, otherwise cut from its middle first. A
 * URL has no spaces to break at, and every character of it matters.
 *
 * Exported for tests.
 */
export function labelLines(url: string, perLine: number): string[] {
  const width = Math.max(1, perLine);
  const text = middleEllipsis(url, width * LABEL_MAX_LINES);
  const lines: string[] = [];
  for (let at = 0; at < text.length; at += width) lines.push(text.slice(at, at + width));
  return lines;
}

export function createLinkHoverLayer(): LinkHoverLayer {
  const element = document.createElement('canvas');
  element.style.cssText = 'position:absolute;left:0;top:0;pointer-events:none';
  element.setAttribute('aria-hidden', 'true');
  element.dataset.terminalLinkHover = '';
  // Transferred at once, while nothing has drawn into it: from here on the
  // main thread draws into the OffscreenCanvas and never touches the element's
  // content again.
  const surface = element.transferControlToOffscreen();
  const ctx = surface.getContext('2d');
  let visible = false;
  let shownKey = '';
  let shownHit: LinkHit | null = null;
  let shownGeometry: LinkHoverGeometry | null = null;
  let shownColor = '';
  let shownAnchor: LinkHoverAnchor | null = null;
  let cssWidth = 0;
  let cssHeight = 0;
  let pixelRatio = 0;
  let advance = 0;
  let fontRequested = false;

  // A canvas never asks for a font: the label's face is loaded on the first
  // show and the label redrawn once it has arrived, as LinkStatus does.
  function requestFont(): void {
    if (fontRequested) return;
    fontRequested = true;
    const redraw = (): void => {
      advance = 0;
      if (visible && shownHit !== null && shownGeometry !== null) {
        draw(shownHit, shownGeometry, shownColor, shownAnchor);
      }
    };
    void document.fonts.load(LABEL_FONT).then(redraw, redraw);
  }

  function sameAnchor(a: LinkHoverAnchor | null, b: LinkHoverAnchor | null): boolean {
    return a === b || (a !== null && b !== null && a.x === b.x && a.y === b.y);
  }

  function sameGeometry(a: LinkHoverGeometry | null, b: LinkHoverGeometry): boolean {
    return (
      a !== null &&
      a.cols === b.cols &&
      a.rows === b.rows &&
      a.charWidth === b.charWidth &&
      a.charHeight === b.charHeight
    );
  }

  /** Sizes the surface to the grid. Only a real change reaches the element or the backing store. */
  function fit(geometry: LinkHoverGeometry): boolean {
    if (ctx === null) return false;
    const width = geometry.cols * geometry.charWidth;
    const height = geometry.rows * geometry.charHeight;
    if (width <= 0 || height <= 0) return false;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    if (width !== cssWidth || height !== cssHeight) {
      cssWidth = width;
      cssHeight = height;
      element.style.width = `${width}px`;
      element.style.height = `${height}px`;
      pixelRatio = 0;
    }
    if (ratio !== pixelRatio) {
      pixelRatio = ratio;
      surface.width = Math.max(1, Math.round(width * ratio));
      surface.height = Math.max(1, Math.round(height * ratio));
    }
    ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    return true;
  }

  function draw(
    hit: LinkHit,
    geometry: LinkHoverGeometry,
    color: string,
    anchor: LinkHoverAnchor | null,
  ): void {
    const first = hit.spans[0];
    const last = hit.spans[hit.spans.length - 1];
    if (ctx === null || first === undefined || last === undefined || !fit(geometry)) return;
    const { charWidth, charHeight } = geometry;
    ctx.clearRect(0, 0, cssWidth, cssHeight);

    ctx.fillStyle = color;
    for (const span of hit.spans) {
      ctx.fillRect(
        span.left * charWidth,
        (span.row + 1) * charHeight - 1,
        (span.right - span.left + 1) * charWidth,
        1,
      );
    }

    ctx.font = LABEL_FONT;
    if (advance <= 0) advance = ctx.measureText('0').width || LABEL_FONT_PX * 0.6;
    const maxWidth = Math.min(LABEL_MAX_CH * advance + 2 * LABEL_PAD_X, cssWidth);
    const lines = labelLines(hit.url, Math.floor((maxWidth - 2 * LABEL_PAD_X) / advance));
    let textWidth = 0;
    for (const line of lines) textWidth = Math.max(textWidth, ctx.measureText(line).width);
    const boxWidth = Math.min(Math.ceil(textWidth) + 2 * LABEL_PAD_X, cssWidth);
    const boxHeight = lines.length * LABEL_LINE_PX + 2 * LABEL_PAD_Y;

    // Above the link, or above the finger that covers it; below either when
    // the top of the grid leaves no room.
    const aimX = anchor === null ? first.left * charWidth : anchor.x - boxWidth / 2;
    const above =
      anchor === null ? first.row * charHeight - LABEL_GAP_PX : anchor.y - FINGER_CLEARANCE_PX;
    const below =
      anchor === null ? (last.row + 1) * charHeight + LABEL_GAP_PX : anchor.y + FINGER_CLEARANCE_PX;
    const x = Math.round(Math.max(0, Math.min(aimX, cssWidth - boxWidth)));
    const y = Math.round(
      above - boxHeight >= 0 ? above - boxHeight : Math.min(below, cssHeight - boxHeight),
    );

    ctx.beginPath();
    ctx.roundRect(x + 0.5, y + 0.5, boxWidth - 1, boxHeight - 1, LABEL_RADIUS);
    ctx.fillStyle = COLORS.lifted;
    ctx.fill();
    ctx.strokeStyle = COLORS.line2;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.save();
    ctx.clip();
    ctx.fillStyle = COLORS.ink;
    ctx.textBaseline = 'middle';
    for (let index = 0; index < lines.length; index += 1) {
      ctx.fillText(
        lines[index] ?? '',
        x + LABEL_PAD_X,
        y + LABEL_PAD_Y + index * LABEL_LINE_PX + LABEL_LINE_PX / 2,
      );
    }
    ctx.restore();
  }

  function hide(): void {
    if (!visible) return;
    visible = false;
    shownHit = null;
    shownKey = '';
    shownAnchor = null;
    ctx?.clearRect(0, 0, cssWidth, cssHeight);
    delete element.dataset.terminalLinkTarget;
    delete element.dataset.terminalLinkSpans;
  }

  function show(
    hit: LinkHit,
    geometry: LinkHoverGeometry,
    color: string,
    anchor: LinkHoverAnchor | null,
  ): void {
    if (hit.spans.length === 0 || geometry.charWidth <= 0 || geometry.charHeight <= 0) {
      hide();
      return;
    }
    // Pointer motion inside one cell repeats the same hit object, and a frame
    // applied under a resting pointer resolves an equal one; redraw only when
    // the link, where it is drawn, or what it is drawn at changed.
    const unmoved =
      visible &&
      sameGeometry(shownGeometry, geometry) &&
      color === shownColor &&
      sameAnchor(anchor, shownAnchor);
    if (unmoved && hit === shownHit) return;
    const key = `${hit.url}\n${hit.spans
      .map((span) => `${span.row},${span.left},${span.right}`)
      .join(';')}`;
    if (unmoved && key === shownKey) {
      shownHit = hit;
      return;
    }
    requestFont();
    draw(hit, geometry, color, anchor);
    if (element.dataset.terminalLinkTarget !== hit.url)
      element.dataset.terminalLinkTarget = hit.url;
    const spans = String(hit.spans.length);
    if (element.dataset.terminalLinkSpans !== spans) element.dataset.terminalLinkSpans = spans;
    visible = true;
    shownHit = hit;
    shownKey = key;
    // Copies: the caller may hand the same objects back with new values.
    shownGeometry = { ...geometry };
    shownColor = color;
    shownAnchor = anchor === null ? null : { ...anchor };
  }

  return {
    element,
    show,
    hide,
    isVisible: () => visible,
  };
}
