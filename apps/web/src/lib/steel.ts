import { createLogger } from '@merkur/logger';

/**
 * Steel: the plan card, the plan tiles and the box rack drawn as machined
 * metal plates, lit from the pointer.
 *
 * One WebGL2 context draws every surface on the screen, one after another,
 * into a detached canvas, and each is copied into its own 2D canvas in the same
 * task; a page of surfaces holds one GPU context rather than one each. A
 * surface draws its plate (a rounded bevel with a brushed or bead-blasted
 * grain) and the marks laid out in its own DOM: CSS places every recess,
 * raised plate, ghost and lamp as an element marked `data-sk`, and the shader
 * follows those boxes, so text and controls stay real elements over the metal.
 *
 * Nothing moves on its own. A surface draws when it is laid out, when its DOM
 * or its parameters change (a selection eases in), and while the pointer moves
 * over a showing screen: the light follows it. Under reduced motion the light
 * stays put and changes land at once.
 */

const logger = createLogger('steel');

export type SteelMaterial = 'graphite' | 'titanium' | 'violet';

export interface SteelParams {
  readonly material: SteelMaterial;
  /** The plate's corner radius, in CSS pixels: the host's own. */
  readonly radius: number;
  /** A tile chosen in its group: the edge takes the accent. */
  readonly selected?: boolean;
  /** Below 1 to recede: a rack shown for what it would hold. */
  readonly dim?: number;
  /**
   * A row of machine notches along the bottom edge: `count` the plan links,
   * `used` lit, and `shown` the row's length, its notches past `count` ringed
   * in the accent (what a chosen upgrade adds).
   */
  readonly slots?: { readonly count: number; readonly used: number; readonly shown: number };
}

/** One surface on screen. */
export interface SteelSurface {
  update(params: SteelParams): void;
  /** The screen the surface sits on is showing; a hidden one neither draws nor follows the pointer. */
  setShown(shown: boolean): void;
  destroy(): void;
}

const VERTEX_SHADER = `#version 300 es
in vec2 p; void main(){ gl_Position = vec4(p, 0.0, 1.0); }`;

/** Marks one surface can draw from its DOM: a recess, a raised plate, a ghost outline, a lamp. */
const MAX_MARKS = 24;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
out vec4 o;
uniform vec2 uRes, uOrg;
uniform float uDpr, uRad, uSel, uAniso, uDim;
uniform vec3 uBase, uSc, uAccent;
uniform vec2 uLight;
uniform float uSlots, uUsed, uShown, uPitch;
uniform vec4 uRow;
uniform int uN;
uniform vec4 uR[${MAX_MARKS}];
uniform vec4 uK[${MAX_MARKS}];

float sdRR(vec2 p, vec2 b, float r){ r = min(r, min(b.x, b.y)); vec2 q = abs(p) - b + r; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r; }
vec2 gRR(vec2 p, vec2 b, float r){
  vec2 g = vec2(sdRR(p + vec2(0.5, 0.0), b, r) - sdRR(p - vec2(0.5, 0.0), b, r),
                sdRR(p + vec2(0.0, 0.5), b, r) - sdRR(p - vec2(0.0, 0.5), b, r));
  return g / max(length(g), 1e-4);
}
float h21(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vn(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), f.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), f.x), f.y); }
vec3 lamp(float k, vec3 acc){
  if (k < 1.5) return vec3(0.247, 0.792, 0.498);
  if (k < 2.5) return acc;
  if (k < 3.5) return vec3(0.93, 0.93, 0.98);
  return vec3(0.878, 0.643, 0.31);
}

void main(){
  vec2 R = uRes / uDpr;
  vec2 px = (gl_FragCoord.xy - uOrg) / uDpr;
  vec2 c = px - R * 0.5;
  vec2 hb = R * 0.5 - 0.5;
  float d = sdRR(c, hb, uRad);
  float cov = clamp(0.5 - d * uDpr, 0.0, 1.0);
  if (cov <= 0.0) { o = vec4(0.0); return; }
  vec2 g = gRR(c, hb, uRad);
  float t = clamp(-d / 4.5, 0.0, 1.0);
  float sl = (1.0 - t) * (1.0 - t) * 1.4;
  vec3 n = normalize(vec3(g * sl, 1.0));
  float bn = vn(vec2(px.x * 0.012, px.y * 1.7)) - 0.5;
  vec2 bb = vec2(vn(px * 0.85) - 0.5, vn(px * 0.85 + 19.1) - 0.5);
  vec3 grain = mix(vec3(bb * 0.022, 0.0), vec3(0.0, bn * 0.06, 0.0), uAniso);
  n = normalize(n + grain);

  float fk = 1.0; vec3 emit = vec3(0.0);
  if (uShown > 0.0) {
    float fi = clamp(floor((px.x - uRow.x) / uPitch), 0.0, 24.0);
    vec2 nc = vec2(uRow.x + fi * uPitch + uRow.z * 0.5, uRow.y);
    vec2 nb = vec2(uRow.z, uRow.w) * 0.5;
    float nr = uRow.w * 0.5;
    float dn = sdRR(px - nc, nb, nr);
    float vis = clamp(uShown - fi, 0.0, 1.0);
    if (fi < uSlots - 0.5) {
      float lit = clamp(uUsed - fi, 0.0, 1.0);
      if (dn < 0.0) {
        fk = 0.3;
        vec2 gn = gRR(px - nc, nb, nr);
        float w = clamp(1.0 + dn / 1.3, 0.0, 1.0);
        n = normalize(vec3(-gn * w * 1.3, 1.0));
        emit += lit * vec3(0.93, 0.93, 0.98) * 0.9;
      } else {
        emit += lit * vec3(0.85, 0.85, 0.95) * exp(-dn * 0.55) * 0.09;
      }
    } else if (vis > 0.0) {
      float ring = 1.0 - smoothstep(0.0, 0.75, abs(dn + 0.35));
      emit += uAccent * 1.5 * ring * vis;
      if (dn < 0.0) emit += uAccent * 0.16 * vis;
    }
  }

  // The marks measured from the DOM, top-down CSS pixels.
  vec2 q = vec2(px.x, R.y - px.y);
  float inWell = 0.0;
  for (int i = 0; i < ${MAX_MARKS}; i++) {
    if (i >= uN) break;
    vec4 r = uR[i]; vec4 k = uK[i];
    vec2 hb2 = r.zw * 0.5; vec2 ctr = r.xy + hb2;
    float rad = k.y;
    float dd = sdRR(q - ctr, hb2, rad);
    int kind = int(k.x + 0.5);
    if (kind == 0) {
      if (dd < 0.0) {
        inWell = 1.0;
        vec2 gq = gRR(q - ctr, hb2, rad);
        float w = clamp(1.0 + dd / 2.2, 0.0, 1.0);
        n = normalize(vec3(-vec2(gq.x, -gq.y) * w * 1.5, 1.0) + grain * 0.6);
        float top = clamp(1.0 - (q.y - r.y) / 7.0, 0.0, 1.0);
        fk = 0.36 * (1.0 - 0.45 * top);
      }
      if (k.z > 0.5) {
        float ring = 1.0 - smoothstep(0.0, 1.0, abs(dd + 0.7));
        emit += uAccent * ring * 0.45;
        if (dd < 0.0) emit += uAccent * 0.13;
      }
    } else if (kind == 1) {
      if (dd < 0.0) {
        vec2 gq = gRR(q - ctr, hb2, rad);
        float w = clamp(1.0 + dd / 2.6, 0.0, 1.0);
        n = normalize(vec3(vec2(gq.x, -gq.y) * w * 1.4, 1.0) + grain);
        fk = k.z > 0.5 ? 0.62 : 1.18;
        if (k.w > 0.5) {
          float ring = 1.0 - smoothstep(0.0, 1.1, abs(dd + 0.9));
          emit += uAccent * (ring * 1.5 + 0.1);
        }
      } else if (inWell > 0.5) {
        float ds = sdRR(q - ctr - vec2(0.0, 1.6), hb2, rad);
        fk *= 1.0 - 0.55 * exp(-max(ds, 0.0) / 2.2);
      }
    } else if (kind == 2) {
      float ring = 1.0 - smoothstep(0.0, 1.0, abs(dd + 0.7));
      emit += uAccent * ring * 1.5;
      if (dd < 0.0) { emit += uAccent * 0.2; fk = max(fk, 0.5); }
    } else if (kind == 4) {
      vec3 lc = lamp(k.z, uAccent);
      if (dd < 0.0) { emit += lc * 1.15; fk = min(fk, 0.25); }
      else emit += lc * exp(-dd * 0.42) * 0.3;
    }
  }

  vec3 eye = vec3(R * 0.5 + uLight * R * vec2(0.35, -0.5), max(R.x, R.y) * 1.25);
  vec3 v = normalize(eye - vec3(px, 0.0));
  vec3 rf = reflect(-v, n);
  vec3 Lk = normalize(vec3(-0.34 + uLight.x * 0.5, 0.40 - uLight.y * 0.4, 1.0));
  vec3 ax = vec3(0.17, 0.0, 0.0) * uAniso;
  float spec = (pow(max(dot(rf, Lk), 0.0), 12.0) + pow(max(dot(normalize(rf + ax), Lk), 0.0), 12.0) + pow(max(dot(normalize(rf - ax), Lk), 0.0), 12.0)) / 3.0;
  float sky = 0.5 + 0.5 * rf.y;
  float fres = pow(1.0 - clamp(n.z, 0.0, 1.0), 1.6);
  vec3 col = uBase * fk * (0.72 + 0.4 * sky);
  col += uSc * spec * 0.6 * min(fk, 1.2);
  col += vec3(0.86, 0.86, 0.95) * fres * 0.5 * clamp(0.55 + 0.6 * dot(n.xy, normalize(vec2(-0.35, 1.0))), 0.0, 1.0);
  col += uAccent * uSel * (1.0 - t) * 0.9;
  col *= uDim;
  col += emit;
  col += (h21(gl_FragCoord.xy) - 0.5) / 255.0;
  o = vec4(col * cov, cov);
}`;

/** The accent, `#7f5af0`, in linear-ish shader units. */
const ACCENT = [0x7f / 255, 0x5a / 255, 0xf0 / 255] as const;

const MATERIALS: Readonly<
  Record<
    SteelMaterial,
    {
      readonly base: readonly [number, number, number];
      readonly sheen: readonly [number, number, number];
      readonly brushed: number;
    }
  >
> = {
  graphite: { base: [0.075, 0.075, 0.09], sheen: [0.32, 0.32, 0.36], brushed: 0 },
  titanium: { base: [0.165, 0.163, 0.17], sheen: [0.52, 0.5, 0.48], brushed: 1 },
  violet: { base: [0.15, 0.095, 0.34], sheen: [0.4, 0.355, 0.53], brushed: 0 },
};

/** Each `data-sk` mark's kind as the shader reads it. */
const MARK_KIND = new Map([
  ['well', 0],
  ['plate', 1],
  ['ghost', 2],
  ['lit', 4],
]);
/** Each lamp's `data-c` colour as the shader reads it. */
const LAMP_COLOUR = new Map([
  ['ok', 1],
  ['acc', 2],
  ['white', 3],
  ['warn', 4],
]);

const UNIFORMS = [
  'uRes',
  'uOrg',
  'uDpr',
  'uRad',
  'uSel',
  'uAniso',
  'uDim',
  'uBase',
  'uSc',
  'uAccent',
  'uLight',
  'uSlots',
  'uUsed',
  'uShown',
  'uPitch',
  'uRow',
  'uN',
  'uR',
  'uK',
] as const;
type UniformName = (typeof UNIFORMS)[number];

/** The values a surface eases between; the light follows the pointer, the rest its parameters. */
interface Look {
  b0: number;
  b1: number;
  b2: number;
  s0: number;
  s1: number;
  s2: number;
  brushed: number;
  selected: number;
  dim: number;
  slots: number;
  used: number;
  shown: number;
  lightX: number;
  lightY: number;
}
type LookKey = keyof Look;

/** How fast each value closes on its target, per second: the light lags the pointer a little. */
const RATE: Partial<Record<LookKey, number>> = { selected: 12, shown: 9, slots: 9, used: 9 };
const DEFAULT_RATE = 7;
/** A value this close to its target has arrived. */
const ARRIVED = 0.002;
/** How far past its own edge a surface's light reaches toward the pointer. */
const LIGHT_REACH = 1.4;
/** The device pixel ratio a surface is drawn at, at most: the grain is finer than a third pixel. */
const MAX_DPR = 2;

function lookOf(params: SteelParams): Look {
  const material = MATERIALS[params.material];
  return {
    b0: material.base[0],
    b1: material.base[1],
    b2: material.base[2],
    s0: material.sheen[0],
    s1: material.sheen[1],
    s2: material.sheen[2],
    brushed: material.brushed,
    selected: params.selected === true ? 1 : 0,
    dim: params.dim ?? 1,
    slots: params.slots?.count ?? 0,
    used: params.slots?.used ?? 0,
    shown: params.slots?.shown ?? 0,
    lightX: 0,
    lightY: 0,
  };
}

/** Every value a surface eases, read once from a look. */
// SAFETY: `lookOf` writes every key of `Look` and no other, so a look's keys are `LookKey`s.
const LOOK_KEYS = Object.keys(lookOf({ material: 'graphite', radius: 0 })) as LookKey[];

interface Surface {
  readonly host: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  readonly context: CanvasRenderingContext2D | null;
  radius: number;
  current: Look;
  target: Look;
  shown: boolean;
  visible: boolean;
  /** Mark rectangles and their kinds, as the shader reads them. */
  readonly rects: Float32Array;
  readonly kinds: Float32Array;
  count: number;
  /** Width kept clear of machine notches at the right: the pool pads sit there. */
  reserve: number;
  measured: boolean;
}

interface Renderer {
  readonly gl: WebGL2RenderingContext;
  readonly canvas: HTMLCanvasElement;
  readonly uniforms: Readonly<Record<UniformName, WebGLUniformLocation | null>>;
}

const surfaces = new Set<Surface>();
let renderer: Renderer | null | undefined;
let frame = 0;
let lastFrameAt = 0;
let following = false;

function reducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (shader === null) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS) === true) return shader;
  logger.warn('steel_shader_failed', { log: gl.getShaderInfoLog(shader) ?? '' });
  return null;
}

/** The one context, made on first use; null where WebGL2 is not available, and the plates stay flat. */
function sharedRenderer(): Renderer | null {
  if (renderer !== undefined) return renderer;
  const canvas = document.createElement('canvas');
  const gl = canvas.getContext('webgl2', {
    alpha: true,
    antialias: false,
    premultipliedAlpha: true,
  });
  renderer = gl === null ? null : buildRenderer(gl, canvas);
  if (renderer === null) logger.warn('steel_unavailable');
  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    renderer = null;
  });
  canvas.addEventListener('webglcontextrestored', () => {
    renderer = gl === null ? null : buildRenderer(gl, canvas);
    for (const surface of surfaces) draw(surface);
  });
  return renderer;
}

function buildRenderer(gl: WebGL2RenderingContext, canvas: HTMLCanvasElement): Renderer | null {
  const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
  const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
  const program = gl.createProgram();
  if (vertex === null || fragment === null) return null;
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.bindAttribLocation(program, 0, 'p');
  gl.linkProgram(program);
  if (gl.getProgramParameter(program, gl.LINK_STATUS) !== true) {
    logger.warn('steel_link_failed', { log: gl.getProgramInfoLog(program) ?? '' });
    return null;
  }
  gl.useProgram(program);
  gl.bindVertexArray(gl.createVertexArray());
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.enable(gl.SCISSOR_TEST);
  gl.clearColor(0, 0, 0, 0);
  // SAFETY: the entries are built from `UNIFORMS`, one per name, so every key is present.
  const uniforms = Object.fromEntries(
    UNIFORMS.map((name) => [name, gl.getUniformLocation(program, name)]),
  ) as Record<UniformName, WebGLUniformLocation | null>;
  gl.uniform3f(uniforms.uAccent, ACCENT[0], ACCENT[1], ACCENT[2]);
  return { gl, canvas, uniforms };
}

/** Reads the surface's marks from its DOM: the elements marked `data-sk` inside it, not inside a nested surface. */
function measure(surface: Surface): void {
  const { host } = surface;
  const box = host.getBoundingClientRect();
  const marks: (readonly number[])[] = [];
  for (const element of host.querySelectorAll<HTMLElement>('[data-sk]')) {
    if (element.closest('[data-steel]') !== host) continue;
    const kind = MARK_KIND.get(element.dataset.sk ?? '');
    if (kind === undefined) continue;
    const rect = element.getBoundingClientRect();
    const colour = element.dataset.c;
    const flag =
      colour !== undefined
        ? (LAMP_COLOUR.get(colour) ?? 1)
        : element.dataset.dim !== undefined
          ? 1
          : 0;
    const chosen = element.getAttribute('aria-checked') === 'true' ? 1 : 0;
    const radius = Number.parseFloat(getComputedStyle(element).borderTopLeftRadius) || 0;
    marks.push([
      kind,
      rect.left - box.left,
      rect.top - box.top,
      rect.width,
      rect.height,
      radius,
      flag,
      chosen,
    ]);
  }
  // Recesses first, so a plate knows it sits in one when its own turn comes.
  marks.sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
  surface.count = Math.min(marks.length, MAX_MARKS);
  surface.rects.fill(0);
  surface.kinds.fill(0);
  for (let index = 0; index < surface.count; index++) {
    const [kind = 0, x = 0, y = 0, width = 0, height = 0, radius = 0, flag = 0, chosen = 0] =
      marks[index] ?? [];
    surface.rects.set([x, y, width, height], index * 4);
    surface.kinds.set([kind, radius, flag, chosen], index * 4);
  }
  const reserved = host.querySelector<HTMLElement>('[data-steel-reserve]');
  surface.reserve = reserved === null ? 0 : box.right - reserved.getBoundingClientRect().left + 10;
  surface.measured = true;
}

function draw(surface: Surface): void {
  const shared = renderer ?? sharedRenderer();
  const { canvas, context, current } = surface;
  if (shared === null || context === null || !surface.shown || !surface.measured) return;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (width === 0 || height === 0) return;
  const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
  const deviceWidth = Math.round(width * dpr);
  const deviceHeight = Math.round(height * dpr);
  const { gl, uniforms: u } = shared;
  // The shared canvas grows to the largest surface and never shrinks: a
  // resize reallocates its buffer, and surfaces are drawn one after another.
  if (shared.canvas.width < deviceWidth) shared.canvas.width = deviceWidth;
  if (shared.canvas.height < deviceHeight) shared.canvas.height = deviceHeight;
  // Drawn at the canvas's top left, where `drawImage` reads it from: GL counts from the bottom.
  const originY = shared.canvas.height - deviceHeight;
  gl.viewport(0, originY, deviceWidth, deviceHeight);
  gl.scissor(0, originY, deviceWidth, deviceHeight);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.uniform2f(u.uRes, deviceWidth, deviceHeight);
  gl.uniform2f(u.uOrg, 0, originY);
  gl.uniform1f(u.uDpr, dpr);
  gl.uniform1f(u.uRad, surface.radius);
  gl.uniform3f(u.uBase, current.b0, current.b1, current.b2);
  gl.uniform3f(u.uSc, current.s0, current.s1, current.s2);
  gl.uniform1f(u.uAniso, current.brushed);
  gl.uniform1f(u.uSel, current.selected);
  gl.uniform1f(u.uDim, current.dim);
  gl.uniform2f(u.uLight, current.lightX, current.lightY);
  gl.uniform1f(u.uSlots, current.slots);
  gl.uniform1f(u.uUsed, current.used);
  gl.uniform1f(u.uShown, current.shown);
  const pitch = Math.min(16, (width - 40 - surface.reserve) / 25);
  gl.uniform1f(u.uPitch, pitch);
  gl.uniform4f(u.uRow, 20, 18, pitch * 0.72, 6);
  gl.uniform1i(u.uN, surface.count);
  gl.uniform4fv(u.uR, surface.rects);
  gl.uniform4fv(u.uK, surface.kinds);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  if (canvas.width !== deviceWidth || canvas.height !== deviceHeight) {
    canvas.width = deviceWidth;
    canvas.height = deviceHeight;
  } else {
    context.clearRect(0, 0, deviceWidth, deviceHeight);
  }
  // In the same task as the draw: the shared buffer is not preserved past it.
  context.drawImage(
    shared.canvas,
    0,
    0,
    deviceWidth,
    deviceHeight,
    0,
    0,
    deviceWidth,
    deviceHeight,
  );
}

function step(now: number): void {
  frame = 0;
  const seconds = lastFrameAt === 0 ? 1 / 60 : Math.min(0.05, (now - lastFrameAt) / 1000);
  lastFrameAt = now;
  let moving = false;
  for (const surface of surfaces) {
    if (!surface.shown || !surface.visible) continue;
    let changed = false;
    for (const key of LOOK_KEYS) {
      const gap = surface.target[key] - surface.current[key];
      if (Math.abs(gap) < ARRIVED) {
        surface.current[key] = surface.target[key];
        continue;
      }
      surface.current[key] += gap * (1 - Math.exp(-seconds * (RATE[key] ?? DEFAULT_RATE)));
      changed = true;
    }
    if (changed) {
      draw(surface);
      moving = true;
    }
  }
  if (moving) frame = requestAnimationFrame(step);
  else lastFrameAt = 0;
}

function kick(): void {
  if (frame === 0) frame = requestAnimationFrame(step);
}

function toward(offset: number, half: number): number {
  return Math.max(-LIGHT_REACH, Math.min(LIGHT_REACH, offset / half));
}

function aimLight(event: PointerEvent): void {
  if (event.pointerType !== 'mouse' && event.pointerType !== 'pen') return;
  let aimed = false;
  for (const surface of surfaces) {
    if (!surface.shown || !surface.visible) continue;
    const box = surface.host.getBoundingClientRect();
    surface.target.lightX = toward(event.clientX - (box.left + box.width / 2), box.width / 2);
    surface.target.lightY = toward(event.clientY - (box.top + box.height / 2), box.height / 2);
    aimed = true;
  }
  if (aimed) kick();
}

function restLight(): void {
  for (const surface of surfaces) {
    surface.target.lightX = 0;
    surface.target.lightY = 0;
  }
  kick();
}

/**
 * The pointer is listened to only while a surface sits on a showing screen,
 * and never under reduced motion: Settings stays mounted behind the terminal,
 * and the terminal's pointer has nothing to light.
 */
function syncFollowing(): void {
  let anyShown = false;
  for (const surface of surfaces) anyShown ||= surface.shown;
  const want = anyShown && !reducedMotion();
  if (want === following) return;
  following = want;
  if (want) {
    document.addEventListener('pointermove', aimLight, { passive: true });
    document.documentElement.addEventListener('pointerleave', restLight);
  } else {
    document.removeEventListener('pointermove', aimLight);
    document.documentElement.removeEventListener('pointerleave', restLight);
  }
}

/**
 * Draws `host` in steel on `canvas`, a child of it laid over its whole box
 * and under its content. The host is marked `data-steel` so a surface inside
 * it keeps its own marks.
 */
export function attachSteel(
  host: HTMLElement,
  canvas: HTMLCanvasElement,
  params: SteelParams,
): SteelSurface {
  host.dataset.steel = '';
  const look = lookOf(params);
  const surface: Surface = {
    host,
    canvas,
    context: canvas.getContext('2d'),
    radius: params.radius,
    current: { ...look },
    target: look,
    shown: true,
    visible: false,
    rects: new Float32Array(MAX_MARKS * 4),
    kinds: new Float32Array(MAX_MARKS * 4),
    count: 0,
    reserve: 0,
    measured: false,
  };
  surfaces.add(surface);
  syncFollowing();

  const relayout = () => {
    measure(surface);
    draw(surface);
  };
  // Layout settles a frame after a DOM change; the marks are read from it.
  let pending = 0;
  const relayoutSoon = () => {
    if (pending === 0) {
      pending = requestAnimationFrame(() => {
        pending = 0;
        relayout();
      });
    }
  };
  const resized = new ResizeObserver(relayoutSoon);
  resized.observe(host);
  const mutated = new MutationObserver(relayoutSoon);
  mutated.observe(host, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['data-sk', 'data-c', 'data-dim', 'aria-checked', 'class', 'style'],
  });
  const seen = new IntersectionObserver((entries) => {
    for (const entry of entries) surface.visible = entry.isIntersecting;
    if (surface.visible) kick();
  });
  seen.observe(host);

  return {
    update(next) {
      surface.radius = next.radius;
      const target = lookOf(next);
      target.lightX = surface.target.lightX;
      target.lightY = surface.target.lightY;
      surface.target = target;
      if (reducedMotion()) surface.current = { ...target };
      draw(surface);
      kick();
    },
    setShown(shown) {
      surface.shown = shown;
      syncFollowing();
      if (shown) relayoutSoon();
    },
    destroy() {
      if (pending !== 0) cancelAnimationFrame(pending);
      resized.disconnect();
      mutated.disconnect();
      seen.disconnect();
      surfaces.delete(surface);
      syncFollowing();
      delete host.dataset.steel;
    },
  };
}
