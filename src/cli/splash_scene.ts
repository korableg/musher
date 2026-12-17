/**
 * `musher run`'s splash as pictures: northern lights over a snowfield, the silhouette of a sled-dog team running along
 * a ridge, the wordmark MUSHER with a moving shine. Computed pixel by pixel (truecolor) and written as half-blocks `▀`,
 * two pixels a cell: the upper one the character's colour, the lower one the background, a colour code only where the
 * colour changes. The scene at a time (`sceneRows`), its collapse into the plaque (`collapseRows`), the plaque the log
 * keeps (`plaqueRows`: one dog and the wordmark in the sky, its right edge fading out — one layout, `Scene.plaque`,
 * which the collapse takes for its last few rows). Pure: no terminal, no timers, no process — the same input gives the
 * same rows (`splash.ts` puts them on the screen).
 */

import { RESET } from './ansi.ts';

type RGB = [number, number, number];

/** A width and a height in terminal cells. */
export interface Size {
  columns: number;
  rows: number;
}

/** The canvas at its largest: a larger window has it centred. */
const SCENE_MAX: Readonly<Size> = { columns: 200, rows: 60 };

const TAU = Math.PI * 2;
const clamp = (v: number, lo = 0, hi = 1) => Math.min(Math.max(v, lo), hi);
const mix = (a: number, b: number, f: number) => a + (b - a) * f;
const mix3 = (a: RGB, b: RGB, f: number): RGB => [mix(a[0], b[0], f), mix(a[1], b[1], f), mix(a[2], b[2], f)];
const smooth = (p: number) => {
  const c = clamp(p);
  return c * c * (3 - 2 * c);
};

/** Fast first, slow at the end: the collapse's pace (the view moves the frame to its corner at the same pace). */
export const easeOut = (p: number): number => 1 - (1 - clamp(p)) ** 3;

/** A number in [0, 1) for a point and a seed: the stars, the glints, the snow — the same on every call. */
function hash(x: number, y: number, seed = 0): number {
  let h = Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(seed | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** A colour along a few stops, `f` in [0, 1]. */
function ramp(stops: readonly RGB[], f: number): RGB {
  const seg = clamp(f) * (stops.length - 1);
  const i = Math.min(Math.floor(seg), stops.length - 2);
  return mix3(stops[i] as RGB, stops[i + 1] as RGB, seg - i);
}

interface Palette {
  aurora: readonly RGB[]; // from the band's lower edge up its rays
  skyTop: RGB;
  skyLow: RGB;
  mountains: RGB; // the far ones, laid thin over the sky
  snowNear: RGB;
  snowFar: RGB;
  silhouette: RGB; // the pines, the team, the tug lines
  spray: RGB; // the snow the dogs' paws kick up
  snowfall: RGB; // the snow in the foreground
  mark: readonly RGB[]; // the wordmark's gradient
  shine: RGB; // what the shine runs the wordmark's colour into
  shadow: RGB; // the wordmark's, a pixel down and right
}

const PALETTE: Palette = {
  aurora: [
    [0.25, 1.0, 0.55],
    [0.12, 0.85, 0.8],
    [0.45, 0.45, 1.0],
    [0.95, 0.35, 0.85],
  ],
  skyTop: [0.008, 0.014, 0.045],
  skyLow: [0.02, 0.055, 0.11],
  mountains: [0.03, 0.075, 0.1],
  snowNear: [0.05, 0.085, 0.14],
  snowFar: [0.1, 0.16, 0.24],
  silhouette: [0.008, 0.014, 0.03],
  spray: [0.9, 0.95, 1],
  snowfall: [1, 1, 1],
  mark: [
    [0.95, 1.0, 1.0],
    [0.45, 1.0, 0.85],
    [0.35, 0.8, 1.0],
    [0.8, 0.6, 1.0],
    [0.95, 1.0, 1.0],
  ],
  shine: [1, 1, 1],
  shadow: [0, 0.01, 0.03],
};

// the sprites: a `#` is a pixel (half a cell)

/** A dog, two strides. */
const DOG = [
  [
    '.............#.#..',
    '.##..........###..',
    '#..#........#####.',
    '#..#........######',
    '.#.##############.',
    '..#############...',
    '..############....',
    '..###......###....',
    '.##.........###...',
    '##...........##...',
  ],
  [
    '.............#.#..',
    '.##..........###..',
    '#..#........#####.',
    '#..#........######',
    '.#.##############.',
    '..#############...',
    '..############....',
    '...###....###.....',
    '....###..###......',
    '.....##..##.......',
  ],
];
/** The sled and the musher. */
const SLED = [
  '.....##.........',
  '.....##.........',
  '....####........',
  '....#####.......',
  '....##..###.....',
  '....##....#.....',
  '....##....#.....',
  '....##....#.....',
  '...###....#.....',
  '..#############.',
  '..#...........##',
  '.##############.',
  '###############.',
];
/** The wordmark's letters, `GLYPH_W` by `GLYPH_H` pixels at scale 1. */
const FONT: Readonly<Record<string, readonly string[]>> = {
  M: ['#...#', '##.##', '#.#.#', '#.#.#', '#...#', '#...#', '#...#'],
  U: ['#...#', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  S: ['.####', '#....', '#....', '.###.', '....#', '....#', '####.'],
  H: ['#...#', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  E: ['#####', '#....', '#....', '####.', '#....', '#....', '#####'],
  R: ['####.', '#...#', '#...#', '####.', '#.#..', '#..#.', '#...#'],
};
const WORD = 'MUSHER';
const GLYPH_W = 5;
const GLYPH_H = 7;
const GLYPH_GAP = 1; // pixels between two letters
const GLYPH_ADVANCE = GLYPH_W + GLYPH_GAP; // from a letter's left edge to the next one's
/** The wordmark's width in pixels at `scale`: its letters and the gaps between them. */
const markWidth = (scale: number) => (WORD.length * GLYPH_ADVANCE - GLYPH_GAP) * scale;
const DOG_W = (DOG[0]?.[0] ?? '').length;
const SLED_W = (SLED[0] ?? '').length;
const GAP = 3; // pixels between the sled and the first dog, and between two dogs
/** How many dogs fit in `room` pixels with the sled. */
const dogsIn = (room: number) => clamp(Math.floor((room - SLED_W) / (DOG_W + GAP)), 0, 4);
const teamWidth = (dogs: number) => SLED_W + dogs * (DOG_W + GAP);

interface Scene {
  w: number;
  h: number; // in pixels: two a terminal row
  t: number; // seconds since the splash began
  plaque: boolean; // the plaque's layout: one dog left of the wordmark in the sky, the right edge fading out
}

/** What the scene shrinks into and the log keeps: six rows, the wordmark at scale 1, one dog left of it. */
const PLAQUE_ROWS = 6;
const PLAQUE_DOG_X = 3; // the plaque's dog, from its left edge (pixels)
const PLAQUE_MARK_X = PLAQUE_DOG_X + DOG_W + 4; // its wordmark, a few pixels right of the dog
const PLAQUE_TAIL = 14; // its columns right of the wordmark: a little room, then the right edge fading out
const PLAQUE_FADE = 12; // the columns at its right edge it fades out over (the tail's last)

/** The plaque's width: the dog, the wordmark, the tail it fades out in. */
const PLAQUE_W = PLAQUE_MARK_X + markWidth(1) + PLAQUE_TAIL;

/** The plaque's width in a window `columns` wide. */
export function plaqueWidth(columns: number): number {
  return Math.min(PLAQUE_W, columns);
}

/** The whole scene, `w` by `h` pixels, at `t`. */
function fullScene(w: number, h: number, t: number): Scene {
  return { w, h, t, plaque: false };
}

/** The plaque for a window `columns` wide, at `t`. */
function plaqueScene(columns: number, t: number): Scene {
  return { w: plaqueWidth(columns), h: PLAQUE_ROWS * 2, t, plaque: true };
}

/** The lights' brightness and colour at a point of the sky. */
function aurora(s: Scene, x: number, y: number, skyH: number): RGB {
  const out: RGB = [0, 0, 0];
  const cx = x / s.w;
  for (let k = 0; k < 3; k++) {
    const swing = Math.sin(cx * TAU * (0.9 + k * 0.55) + s.t * (0.35 + k * 0.12) + k * 1.7);
    const ripple = Math.sin(cx * TAU * (2.3 + k) - s.t * (0.5 + k * 0.2) + k);
    const yk = (0.34 + k * 0.17 + 0.09 * swing + 0.05 * ripple) * skyH;
    const d = y - yk;
    const tail = skyH * (0.3 + k * 0.05);
    const ray = 0.55 + 0.45 * Math.sin(x * 1.7 + Math.sin(x * 0.29 + s.t * 0.8 + k * 2) * 2.6);
    const body = d < 0 ? Math.exp(d / tail) * ray : Math.exp(-d / 1.1) * 0.35;
    const edge = Math.exp(-(d * d) / 3.2);
    const along = 0.55 + 0.45 * Math.sin(cx * TAU * (1.2 + k * 0.4) + s.t * (0.55 - k * 0.1) + k * 2.3);
    const intensity = (edge * 0.85 + body * 0.7) * along * (0.95 - k * 0.2);
    const color = ramp(PALETTE.aurora, d < 0 ? -d / (tail * 2.4) : 0);
    out[0] += color[0] * intensity;
    out[1] += color[1] * intensity;
    out[2] += color[2] * intensity;
  }
  return out;
}

/** The scene's pixels, RGB in [0, 1], row by row. */
function render(s: Scene): Float32Array {
  const { w, h, t } = s;
  const buf = new Float32Array(w * h * 3);
  const horizon = s.plaque ? h - 3 : Math.round(h * 0.58);
  const put = (x: number, y: number, c: RGB, a = 1) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = (Math.floor(y) * w + Math.floor(x)) * 3;
    buf[i] = mix(buf[i] ?? 0, c[0], a);
    buf[i + 1] = mix(buf[i + 1] ?? 0, c[1], a);
    buf[i + 2] = mix(buf[i + 2] ?? 0, c[2], a);
  };
  const dim = s.plaque ? 0.55 : 1; // the plaque's lights are quieter: the wordmark is over the sky

  // the sky, the lights, the stars
  for (let y = 0; y < horizon; y++)
    for (let x = 0; x < w; x++) {
      const base = mix3(PALETTE.skyTop, PALETTE.skyLow, y / horizon);
      const glow = aurora(s, x, y, horizon);
      const lum = glow[0] + glow[1] + glow[2];
      let star = 0;
      if (hash(x, y, 7) < 0.013) {
        const twinkle = 0.5 + 0.5 * Math.sin(t * (2 + hash(x, y, 9) * 4) + hash(x, y, 3) * 40);
        star = (0.35 + 0.65 * twinkle) * clamp(1 - lum * 0.9);
      }
      const r = base[0] + glow[0] * dim + star;
      const g = base[1] + glow[1] * dim + star;
      const b = base[2] + glow[2] * dim + star * 1.05;
      put(x, y, [r, g, b]);
    }

  // the near hill's crest: the team runs along it; a light haze over it, the silhouette reads against it
  const crest = (x: number) => {
    if (s.plaque) return horizon;
    const u = x + t * 4;
    return horizon + Math.round(1.6 * Math.sin(u * 0.045) + 0.8 * Math.sin(u * 0.11));
  };
  const hazeColor = mix3(PALETTE.aurora[0] as RGB, PALETTE.aurora[1] as RGB, 0.5);
  for (let x = 0; x < w; x++) {
    const edge = crest(x);
    for (let y = Math.max(edge - 14, 0); y < edge; y++) {
      const k = 0.6 * Math.exp(-(edge - y) / 5) * dim;
      const i = (y * w + x) * 3;
      buf[i] = (buf[i] ?? 0) + hazeColor[0] * k;
      buf[i + 1] = (buf[i + 1] ?? 0) + hazeColor[1] * k;
      buf[i + 2] = (buf[i + 2] ?? 0) + hazeColor[2] * k;
    }
  }

  // the far mountains: low, soft, moving slowly
  if (!s.plaque)
    for (let x = 0; x < w; x++) {
      const u = x + t * 1.2;
      const n = 0.5 + 0.3 * Math.sin(u * 0.045 + 1) + 0.14 * Math.sin(u * 0.11 + 2.4) + 0.06 * Math.sin(u * 0.31);
      const top = crest(x) - 1 - Math.round(n * h * 0.05);
      for (let y = top; y < crest(x); y++) put(x, y, PALETTE.mountains, y === top ? 0.22 : 0.38);
    }

  // the snowfield: the lights mirrored in it, glints
  for (let x = 0; x < w; x++) {
    const edge = crest(x);
    for (let y = edge; y < h; y++) {
      const depth = (y - edge) / Math.max(h - edge, 1);
      const base = mix3(PALETTE.snowFar, PALETTE.snowNear, depth);
      const mirror = aurora(s, x + Math.sin(y * 0.9 + t * 1.5) * 1.5, edge - (y - edge) * 1.7 - 2, horizon);
      const k = 0.5 * Math.exp(-depth * 2.2) * dim;
      const glint = hash(x, y, 11) < 0.02 ? 0.25 * (0.5 + 0.5 * Math.sin(t * 5 + hash(x, y, 5) * 30)) : 0;
      const lip = y === edge ? 0.16 : 0; // the crest's edge lighter
      const r = base[0] + mirror[0] * k + glint + lip;
      const g = base[1] + mirror[1] * k + glint + lip;
      const b = base[2] + mirror[2] * k + glint + lip;
      put(x, y, [r, g, b]);
    }
  }

  // pines at the frame's edges: they frame the scene, the middle stays free
  const dark = PALETTE.silhouette;
  if (!s.plaque) {
    const pine = (center: number, base: number, height: number) => {
      for (let i = 0; i < height; i++) {
        const tier = i % 4; // the tiers of branches
        const half = Math.floor((i / height) * (height * 0.32)) + (tier === 3 ? 1 : 0) - (tier === 0 && i > 0 ? 1 : 0);
        for (let dx = -Math.max(half, 0); dx <= Math.max(half, 0); dx++) put(center + dx, base - height + i, dark);
      }
      put(center, base, dark);
      put(center, base + 1, dark);
    };
    const tall = Math.round(h * 0.42);
    pine(Math.round(w * 0.045), crest(4) + 5, tall);
    pine(Math.round(w * 0.11), crest(12) + 3, Math.round(tall * 0.62));
    pine(Math.round(w * 0.955), crest(w - 5) + 5, Math.round(tall * 0.9));
    pine(Math.round(w * 0.895), crest(w - 12) + 3, Math.round(tall * 0.55));
  }

  // the team: a dark silhouette on the crest, its paws following the ground; the plaque's, one dog
  const rim: RGB = [0.03 + hazeColor[0] * 0.16, 0.05 + hazeColor[1] * 0.16, 0.08 + hazeColor[2] * 0.16];
  const sprite = (rows: readonly string[], left: number, bottom: number) => {
    rows.forEach((row, r) => {
      for (let i = 0; i < row.length; i++) {
        if (row[i] !== '#') continue;
        const above = r === 0 || rows[r - 1]?.[i] !== '#'; // its top edge catches the haze
        put(left + i, bottom - rows.length + 1 + r, above ? rim : dark);
      }
    });
  };
  if (s.plaque) sprite(DOG[0] ?? [], PLAQUE_DOG_X, horizon);
  else {
    const dogs = dogsIn(Math.round(w * 0.74));
    const teamW = teamWidth(dogs);
    const x0 = Math.round(mix(-teamW - 4, Math.round((w - teamW) / 2), easeOut((t - 0.15) / 1.7)));
    const gait = Math.floor(t * 9);
    const foot = (x: number) => crest(clamp(Math.round(x), 0, w - 1));
    sprite(SLED, x0, foot(x0 + SLED_W / 2));
    for (let d = 0; d < dogs; d++) {
      const left = x0 + SLED_W + GAP + d * (DOG_W + GAP);
      const bounce = (gait + d) % 2;
      const paws = foot(left + DOG_W / 2);
      // the tug line from the sled (or the dog behind) to this dog
      const from = d === 0 ? x0 + SLED_W - 2 : left - GAP - 3;
      const y1 = (d === 0 ? foot(x0 + SLED_W / 2) : foot(left - GAP - DOG_W / 2)) - 5;
      const span = Math.max(left + 2 - from, 1);
      for (let x = from; x <= left + 2; x++) put(x, Math.round(mix(y1, paws - 5, (x - from) / span)), dark);
      sprite(DOG[bounce] ?? [], left, paws - bounce);
      // the snow its paws kick up
      for (let i = 0; i < 3; i++) {
        if (hash(d, i, gait) >= 0.6) continue;
        const x = left - 1 - i * 2 - Math.floor(hash(d, i, gait + 5) * 2);
        put(x, paws - Math.floor(hash(i, d, gait) * 3), PALETTE.spray, 0.55);
      }
    }
  }

  // the wordmark: a gradient along its diagonal, and a shine
  const scale = s.plaque ? 1 : w >= 150 && h >= 60 ? 3 : 2;
  const markW = markWidth(scale);
  const markH = GLYPH_H * scale;
  const mx = s.plaque ? PLAQUE_MARK_X : Math.round((w - markW) / 2);
  const inSky = Math.max(Math.floor((horizon - markH) / 2), 0);
  const my = s.plaque ? inSky : Math.round(horizon + (h - horizon - markH) * 0.62);
  const appear = s.plaque ? 1 : smooth((t - 0.9) / 0.7);
  const phase = s.plaque ? 0 : (1 - easeOut(t / 3.2)) * 2.5;
  const shinePos = s.plaque ? -1 : ((t - 1.3) % 3) / 1.1; // the shine runs by once in three seconds
  if (appear > 0)
    for (let li = 0; li < WORD.length; li++) {
      const glyph = FONT[WORD[li] ?? ''] ?? [];
      for (let gy = 0; gy < GLYPH_H; gy++)
        for (let gx = 0; gx < GLYPH_W; gx++) {
          if (glyph[gy]?.[gx] !== '#') continue;
          for (let sy = 0; sy < scale; sy++)
            for (let sx = 0; sx < scale; sx++) {
              const px = mx + (li * GLYPH_ADVANCE + gx) * scale + sx;
              const py = my + gy * scale + sy;
              const along = (px - mx) / markW;
              const f = ((((along * 0.8 + (py - my) / markH) * 0.5 + phase) % 1) + 1) % 1;
              const color = ramp(PALETTE.mark, f);
              const shine = clamp(1 - Math.abs(along + ((py - my) / markH) * 0.25 - shinePos) / 0.16);
              put(px + 1, py + 1, PALETTE.shadow, 0.45 * appear);
              put(px, py, mix3(color, PALETTE.shine, shine), appear);
            }
        }
    }

  // snow in the foreground
  if (!s.plaque)
    for (let i = 0; i < Math.floor(w * 0.55); i++) {
      const speed = 5 + hash(i, 1, 31) * 12;
      const x = (((hash(i, 2, 32) * w - t * (9 + hash(i, 3, 33) * 16)) % w) + w) % w;
      const y = (hash(i, 4, 34) * h + t * speed) % h;
      put(x, y, PALETTE.snowfall, 0.35 + hash(i, 5, 35) * 0.5);
    }

  // out of the dark, and the vignette
  const fade = s.plaque ? 1 : easeOut(t / 0.6);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const ex = (x / w - 0.5) * 2;
      const vignette = s.plaque ? clamp((w - x) / PLAQUE_FADE) : 1 - 0.3 * ex * ex * ex * ex;
      const i = (y * w + x) * 3;
      for (let c = 0; c < 3; c++) buf[i + c] = clamp((buf[i + c] ?? 0) * fade * vignette);
    }
  return buf;
}

/** A pixel's channel as a byte, the shadows lifted a little. */
const byte = (v: number) => Math.round(clamp(v) ** (1 / 1.25) * 255);

/** The pixels as half-blocks, a row of the terminal per two rows of pixels, `w` cells each. */
function toAnsi(buf: Float32Array, w: number, h: number): string[] {
  const lines: string[] = [];
  for (let row = 0; row < h / 2; row++) {
    let line = '';
    let fg = '';
    let bg = '';
    for (let x = 0; x < w; x++) {
      const a = (row * 2 * w + x) * 3;
      const b = ((row * 2 + 1) * w + x) * 3;
      const top = `${byte(buf[a] ?? 0)};${byte(buf[a + 1] ?? 0)};${byte(buf[a + 2] ?? 0)}`;
      const bottom = `${byte(buf[b] ?? 0)};${byte(buf[b + 1] ?? 0)};${byte(buf[b + 2] ?? 0)}`;
      if (top !== fg) {
        fg = top;
        line += `\x1b[38;2;${top}m`;
      }
      if (bottom !== bg) {
        bg = bottom;
        line += `\x1b[48;2;${bottom}m`;
      }
      line += '▀';
    }
    lines.push(`${line}${RESET}`);
  }
  return lines;
}

/** The canvas for a window's room (its rows less the hint's): the window's size, at most `SCENE_MAX`. */
export function sceneSize(columns: number, rows: number): Size {
  return {
    columns: clamp(columns, 1, SCENE_MAX.columns),
    rows: clamp(rows, 1, SCENE_MAX.rows),
  };
}

/** The whole scene at `t` seconds, `rows` rows of `columns` cells. */
export function sceneRows(columns: number, rows: number, t: number): string[] {
  const scene = fullScene(columns, rows * 2, t);
  return toAnsi(render(scene), scene.w, scene.h);
}

/**
 * The scene shrinking into the plaque, `progress` (0 to 1) of the way: its height and width eased down to the
 * plaque's (`easeOut`), the scene frozen at `t` until it is a few rows from the plaque's height, then the plaque's own;
 * dimmed in the middle, where the layout changes. As many rows, each as wide, as the frame is now: at 0 the whole
 * scene, at 1 the plaque (`plaqueRows` at the same `t`).
 */
export function collapseRows(columns: number, rows: number, t: number, progress: number): string[] {
  const p = easeOut(progress);
  const height = Math.max(Math.round(mix(rows, PLAQUE_ROWS, p)), PLAQUE_ROWS);
  const width = Math.round(mix(columns, plaqueWidth(columns), p));
  const frame = { w: width, h: height * 2 };
  // a few rows from the plaque's height: the plaque's layout, in the frame as it is now
  const scene = height <= PLAQUE_ROWS + 3 ? { ...plaqueScene(columns, t), ...frame } : fullScene(frame.w, frame.h, t);
  const pixels = render(scene);
  const dip = 1 - 0.55 * Math.sin(Math.PI * clamp(progress));
  for (let i = 0; i < pixels.length; i++) pixels[i] = (pixels[i] ?? 0) * dip;
  return toAnsi(pixels, scene.w, scene.h);
}

/** The plaque at `t` for a window `columns` wide: six rows, `plaqueWidth(columns)` cells each. */
export function plaqueRows(columns: number, t: number): string[] {
  const scene = plaqueScene(columns, t);
  return toAnsi(render(scene), scene.w, scene.h);
}
