// A picture for a recording: eight bots with names draw one landscape together, in three passes:
// broad see-through washes, then the lines, then the wordmark over it all. Run the server with SHOW=1
// and open the page with ?app&names to see the names beside the pointers.
//
// The bots are pens like any visitor's (pens.ts): what they draw goes into `cursors` and `strokes`, and
// pages, the terminal table and every other reader see it come out of SQLite through live queries.

import type { Pens } from "./pens.ts";
import { MAX_POINTS } from "./public/world.ts";
import { flattenPath, plan, type Hand, type Step, type XY } from "./shapes.ts";

type Line = { color: string; width: number; line: XY[] };

export const NAMES = ["Ada", "Bea", "Cal", "Dev", "Eli", "Flo", "Gus", "Hal"] as const;
type Name = (typeof NAMES)[number];

/** The same picture every time: a seeded generator for every wobble in it. */
function seeded(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const random = seeded(20261216);
const between = (a: number, b: number) => a + random() * (b - a);
const r1 = (n: number) => Math.round(n * 10) / 10;

/** Strokes from SVG path data, one per subpath. */
const path = (color: string, width: number, d: string): Line[] => flattenPath(d).map((line) => ({ color, width, line }));
const poly = (color: string, width: number, pts: XY[]): Line => ({ color, width, line: pts.map(([x, y]): XY => [r1(x), r1(y)]) });

/** A broad wash along a band: brush strokes of a hand's length, each a little uneven, a row every `step`. */
function wash(color: string, x0: number, x1: number, y: number, rows = 1, step = 26, width = 24): Line[] {
  const out: Line[] = [];
  for (let r = 0; r < rows; r++) {
    let x = x0 + between(-12, 6);
    const yy = y + r * step;
    for (;;) {
      const end = Math.min(x1 + between(-6, 12), x + between(130, 260));
      const slope = between(-9, 9);
      const n = Math.max(2, Math.round((end - x) / 36));
      const pts: XY[] = [];
      for (let i = 0; i <= n; i++) pts.push([x + ((end - x) * i) / n, yy + slope * (i / n) + between(-2.5, 2.5)]);
      out.push(poly(color, width, random() < 0.5 ? pts : pts.reverse()));
      if (end >= x1 - 6) break;
      x = end - between(8, 34);
    }
  }
  return out;
}

/** Back and forth across [x0, x1], `passes` times, a little lower each time: a column of colour. */
function zigzag(color: string, x0: number, x1: number, y: number, passes: number, step = 18, width = 24): Line {
  const pts: XY[] = [];
  for (let i = 0; i <= passes; i++) {
    const x = i % 2 ? x1 + between(-25, 5) : x0 + between(-5, 25);
    pts.push([x, y + i * step + between(-4, 4)]);
  }
  return poly(color, width, pts);
}

/** A wash filling a mountain: zigzag between its two slopes, from just under the peak to its foot. */
function slopes(color: string, foot: [number, number], peak: XY, base: number, step = 20, width = 24): Line {
  const [left, right] = foot;
  const [px, py] = peak;
  const pts: XY[] = [];
  let side = 0;
  for (let y = py + 16; y <= base; y += step / 2, side ^= 1) {
    const k = (y - py) / (base - py);
    const x = side ? px + (right - px) * k - 6 : px + (left - px) * k + 6;
    pts.push([x + between(-4, 4), y]);
  }
  return poly(color, width, pts);
}

/** A loose spiral, from the outside in: a filled round patch. */
function spiral(color: string, cx: number, cy: number, r: number, width: number, turns = 3): Line {
  const pts: XY[] = [];
  const n = turns * 28;
  for (let i = 0; i <= n; i++) {
    const a = (i / 28) * Math.PI * 2;
    const rr = r * (1 - i / n) + 2;
    pts.push([cx + Math.cos(a) * rr, cy + Math.sin(a) * rr]);
  }
  return poly(color, width, pts);
}

/** A pine: a trunk, then branches zigzagging down it, wider toward the ground. */
function pine(x: number, ground: number, h: number): Line {
  const top = ground - h;
  const pts: XY[] = [[x, ground + 2], [x, top]];
  const tiers = Math.round(h / 9);
  for (let i = 1; i <= tiers; i++) {
    const y = top + (i / tiers) * (h - 6);
    const w = 3 + (i / tiers) * (h * 0.26);
    pts.push([x - w, y], [x + w, y - 2], [x, y - 1]);
  }
  return poly("green", 2, pts);
}

const WOODS: Line[] = [];
for (let x = -392; x <= -250; x += between(13, 19)) WOODS.push(pine(x, 36 + between(-2, 3), between(36, 70)));
const COPSE: Line[] = [];
for (let x = 318; x <= 396; x += between(14, 20)) COPSE.push(pine(x, 30 + between(-2, 3), between(30, 54)));

/** Lines on the water: short, flat, scattered over the lake. */
const RIPPLES: Line[] = [];
for (let i = 0; i < 22; i++) {
  const y = between(70, 290);
  const x = between(-390, 360);
  const len = between(26, 80);
  RIPPLES.push(poly("blue", 2, [[x, y], [x + len * 0.5, y + between(-1.5, 1.5)], [x + len, y]]));
}

/** The sun on the water: short lines under it, shorter as they go down. */
const SUN: XY = [15, -30];
const GLINT: Line[] = [];
for (let y = 50, i = 0; y <= 250; y += 12, i++) {
  const half = 36 - i * 1.3 + between(-6, 6);
  GLINT.push(poly(i % 3 === 2 ? "gold" : "orange", 2, [[SUN[0] - half, y], [SUN[0] + half, y + between(-1, 1)]]));
}

/** Grass and reeds along the bottom corners. */
const REEDS: Line[][] = [];
for (const [from, to] of [[-396, -236], [224, 396]] as const) {
  REEDS.push([]);
  for (let x = from; x <= to; x += between(11, 17)) {
    const h = between(36, 84);
    const lean = between(-14, 14);
    REEDS.at(-1)!.push(poly("green", 2, [[x, 400], [x + lean * 0.3, 400 - h * 0.5], [x + lean, 400 - h]]));
  }
}

/** The boat, its mast at BOAT, and its sails' hatching: flat lines inside each sail, a hand's shading. */
const BOAT = -175;
const at = (d: string) => d.replace(/(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)/g, (_, x: string, y: string) => `${+x + BOAT} ${y}`);
const HATCH: Line[] = [];
for (let y = 76; y <= 188; y += 12) {
  HATCH.push(poly("orange", 2, [[BOAT + 10, y], [BOAT + 10 + ((y - 50) / 145) * 64, y]]));
  HATCH.push(poly("orange", 2, [[BOAT - 10, y], [BOAT - 10 - ((y - 64) / 131) * 50, y]]));
}

// The wordmark: "sqlive" as one line per letter, a broad pen, on the clear sky above the mountains.
const K = 1.25;
const X0 = -254;
const BASE = -205;
const letter = (off: number, d: string, color = "ink", width = 24): Line[] =>
  flattenPath(d).map((line) => ({ color, width, line: line.map(([x, y]): XY => [r1(X0 + (off + x) * K), r1(BASE + y * K)]) }));
const WORD: Record<string, Line[]> = {
  s: letter(0, "M 44 -57 C 38 -71 8 -73 5 -55 C 2 -38 46 -40 47 -19 C 48 0 12 4 3 -13"),
  q: letter(78, "M 56 -35 A 28 35 0 1 1 0 -35 A 28 35 0 1 1 56 -35 M 57 -70 L 57 42"),
  l: letter(165, "M 10 -124 L 10 0"),
  i: letter(215, "M 10 -70 L 10 0"),
  dot: letter(215, "M 10 -103 L 10.6 -102"),
  v: letter(265, "M 0 -70 L 28 0 L 56 -70"),
  e: letter(351, "M 3 -34 L 55 -34 C 56 -60 42 -72 28 -72 C 11 -72 0 -56 0 -35 C 0 -12 13 2 30 2 C 42 2 50 -4 54 -12"),
};

/** What each bot draws in each pass. */
const PARTS: Record<Name, [Line[], Line[], Line[]]> = {
  Ada: [
    [...wash("sky", -395, 395, -396, 1, 8), ...wash("sky", -395, -70, -152, 1, 26)],
    [
      ...path("purple", 3, "M -400 36 L -340 -20 L -305 -8 L -210 -128 L -178 -88 L -156 -98 L -80 -6 L -40 36"),
      ...path("purple", 2, "M -210 -128 L -222 -80 L -200 -42 L -216 10 M -178 -88 L -166 -50 L -182 -10 M -305 -8 L -292 18"),
      ...path("blue", 2, "M -234 -96 L -222 -106 L -210 -92 L -198 -105 L -186 -94"),
      ...COPSE,
    ],
    WORD.s!,
  ],
  Bea: [
    [...wash("sky", 90, 395, -150, 1, 26), ...wash("sky", -60, 110, -110, 1, 22), ...wash("sky", -395, 60, 262, 1, 22)],
    [
      ...path("blue", 3, "M 70 36 L 140 -24 L 172 -10 L 250 -112 L 284 -70 L 310 -82 L 400 0"),
      ...path("blue", 2, "M 250 -112 L 238 -66 L 258 -28 L 242 20 M 172 -10 L 184 18"),
      ...path("blue", 2, "M -384 -356 C -390 -374 -364 -382 -354 -370 C -346 -388 -310 -386 -310 -368 C -296 -370 -290 -354 -302 -350 Z"),
      ...path("blue", 2, "M 318 -138 C 312 -156 340 -164 350 -152 C 360 -170 394 -166 392 -148 C 404 -148 404 -132 392 -128 Z"),
      ...REEDS[1]!,
    ],
    WORD.q!,
  ],
  Cal: [
    [spiral("gold", SUN[0], SUN[1], 66, 24, 3), ...wash("gold", -90, 120, -76, 1, 14, 20), ...wash("green", 70, 395, 28, 1, 8, 16)],
    [
      ...path("orange", 3, `M ${SUN[0] + 46} ${SUN[1]} A 46 46 0 1 1 ${SUN[0] - 46} ${SUN[1]} A 46 46 0 1 1 ${SUN[0] + 46} ${SUN[1]}`),
      ...path("orange", 2, `M ${SUN[0] - 44} ${SUN[1] + 12} L ${SUN[0] + 44} ${SUN[1] + 12} M ${SUN[0] - 39} ${SUN[1] + 24} L ${SUN[0] + 39} ${SUN[1] + 24} M ${SUN[0] - 29} ${SUN[1] + 36} L ${SUN[0] + 29} ${SUN[1] + 36}`),
      ...path("ink", 2, "M 92 -92 Q 99 -99 106 -92 Q 113 -99 120 -92 M 128 -116 Q 134 -122 140 -116 Q 146 -122 152 -116 M 70 -122 Q 75 -127 80 -122 Q 85 -127 90 -122"),
      ...RIPPLES.slice(16),
    ],
    WORD.l!,
  ],
  Dev: [
    [slopes("purple", [-395, -40], [-210, -128], 36, 30), slopes("purple", [70, 400], [250, -112], 34, 30)],
    WOODS,
    WORD.i!,
  ],
  Eli: [
    [...wash("teal", -395, 395, 62, 1, 26), ...wash("teal", -395, -40, 150, 1, 26), ...wash("teal", 60, 395, 236, 1, 26)],
    [
      ...path("red", 3, at("M -72 204 L 72 204 L 50 232 L -50 232 Z")),
      ...path("red", 2, at("M 0 204 L 0 40 M 0 40 L 24 47 L 0 54")),
      ...path("orange", 3, at("M 8 56 L 8 196 L 76 196 Z M -8 70 L -8 196 L -62 196 Z")),
      ...HATCH,
    ],
    WORD.dot!,
  ],
  Flo: [
    [...wash("sky", -20, 395, 108, 1, 26), ...wash("sky", -395, 395, 196, 1, 26)],
    RIPPLES.slice(0, 16),
    WORD.v!,
  ],
  Gus: [
    [zigzag("gold", SUN[0] - 32, SUN[0] + 32, 48, 8, 24, 24), ...wash("gold", -40, 70, 16, 1, 8, 16), ...wash("green", -395, -40, 30, 1, 8, 16)],
    [
      ...GLINT,
      ...path("red", 2, "M -130 36 L -130 12 L -92 12 L -92 36 M -136 14 L -111 -8 L -86 14 M -115 36 L -115 22 L -107 22 L -107 36"),
      ...path("red", 2, at("M -60 246 Q -40 240 -20 246 Q 0 252 20 246 Q 40 240 60 246 M -44 262 Q -24 256 -4 262 Q 16 268 36 262")),
    ],
    WORD.e!,
  ],
  Hal: [
    [...wash("green", -395, 395, 314, 1, 26), ...wash("green", -395, 395, 366, 1, 22)],
    REEDS[0]!,
    [spiral("red", 300, -296, 13, 14, 2)],
  ],
};

/** When each pass starts, seconds after the show does. */
const PASSES = [0, 11.5, 31];
const WHERE: Record<Name, XY> = {
  Ada: [-300, -330], Bea: [120, -300], Cal: [320, -200], Dev: [-120, -90],
  Eli: [-260, 120], Flo: [200, 160], Gus: [60, 260], Hal: [-60, 340],
};
/** Where each bot moves off to when the picture is done, clear of the wordmark. */
const REST: Record<Name, XY> = {
  Ada: [-318, 96], Bea: [296, 118], Cal: [150, 252], Dev: [-96, 300],
  Eli: [-236, 262], Flo: [64, 150], Gus: [226, 322], Hal: [-336, 332],
};

function hand(pass: number): Hand {
  // Washes go fast, lines slower, small lines slowest; letters steady.
  const pace = [640, 330, 300][pass]!;
  // Between washes the brush barely lifts; between lines the hand looks first.
  const gap = pass === 0 ? between(30, 80) : between(90, 220);
  return { speed: (len) => Math.max(150, Math.min(pace, len / 0.9)), gap, maxPoints: MAX_POINTS };
}

/** The pointer moving to `to`, easing in and out, over `ms`. */
function travel([x, y]: XY, [tx, ty]: XY, from: number, ms: number): Step[] {
  const steps: Step[] = [];
  for (let t = 40; t <= ms; t += 40) {
    const k = t / ms;
    const e = k < 0.5 ? 2 * k * k : 1 - 2 * (1 - k) * (1 - k);
    steps.push({ at: from + t, type: "cursor_moved", x: r1(x + (tx - x) * e), y: r1(y + (ty - y) * e) });
  }
  return steps;
}

/** The pointer drifting while its bot waits for the next pass. */
function idle([x, y]: XY, from: number, until: number): Step[] {
  const steps: Step[] = [];
  const [dx, dy] = [between(-30, 30), between(-22, 22)];
  const ms = until - from;
  for (let t = 40; t < ms; t += 40) {
    const k = t / ms;
    const e = k < 0.5 ? 2 * k * k : 1 - 2 * (1 - k) * (1 - k);
    steps.push({ at: from + t, type: "cursor_moved", x: r1(x + dx * e), y: r1(y + dy * e) });
  }
  return steps;
}

/** When each bot finishes each pass, ms: for checking the picture's timing. */
export const TIMING = {} as Record<Name, number[]>;

function script(name: Name): Step[] {
  let pos = WHERE[name];
  TIMING[name] = [];
  const steps: Step[] = [{ at: 0, type: "cursor_moved", x: pos[0], y: pos[1] }];
  let at = 300;
  PARTS[name].forEach((lines, pass) => {
    const start = PASSES[pass]! * 1000 + between(0, 900);
    if (at < start) steps.push(...idle(pos, at, start));
    at = Math.max(at, start);
    for (const s of plan(lines, pos, hand(pass))) steps.push({ ...s, at: at + s.at });
    at = steps.at(-1)!.at;
    TIMING[name].push(Math.round(at));
    const last = steps.findLast((s): s is Exclude<Step, { type: "pen" }> => s.type !== "pen");
    if (last) pos = [last.x, last.y];
  });
  // Done: a fine pen again, and off the wordmark, so the picture shows whole.
  const pen = steps.findLast((s): s is Extract<Step, { type: "pen" }> => s.type === "pen");
  steps.push({ at: at + 300, type: "pen", color: pen?.color ?? "ink", width: 3 });
  steps.push(...travel(pos, REST[name], at + 300, between(900, 1400)));
  at = steps.at(-1)!.at;
  steps.push(...idle(REST[name], at, at + 2000));
  return steps;
}

/** How long the show runs, ms: until the last bot is done. */
export const SCRIPTS = Object.fromEntries(NAMES.map((n) => [n, script(n)])) as Record<Name, Step[]>;
export const SHOW_MS = Math.max(...Object.values(SCRIPTS).map((s) => s.at(-1)!.at));

/**
 * Runs the show once someone is watching: clears the board, then the eight bots draw. They stay on
 * the board, still, once it is done.
 */
export function startShow(pens: Pens, clear: () => void, watching: () => boolean) {
  const wait = setInterval(() => {
    if (!watching()) return;
    clearInterval(wait);
    clear();
    const t0 = performance.now() + 1200;
    const next = Object.fromEntries(NAMES.map((n) => [n, 0])) as Record<Name, number>;
    const tick = setInterval(() => {
      const now = performance.now();
      let left = 0;
      for (const name of NAMES) {
        const steps = SCRIPTS[name];
        let i = next[name];
        for (; i < steps.length && t0 + steps[i]!.at <= now; i++) {
          const s = steps[i]!;
          if (s.type === "pen") {
            pens.take(name, "color_changed", { color: s.color });
            pens.take(name, "width_changed", { width: s.width });
          } else pens.take(name, s.type, { x: s.x, y: s.y, t: t0 + s.at });
        }
        next[name] = i;
        left += steps.length - i;
      }
      if (!left) clearInterval(tick);
    }, 10);
  }, 100);
}
