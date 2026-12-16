// Geometry for the bots: SVG path data as lines, and lines as what a hand does over time: the pointer
// travels to a stroke, presses, moves along it, lets go.

export type XY = [x: number, y: number];

/** Coordinates go out to a tenth of a pixel: whole pixels make a small circle lumpy. */
const tenth = (v: number) => Math.round(v * 10) / 10;

const isCommand = (t: string) => /^[a-z]$/i.test(t);

/**
 * SVG path data as polylines, one per subpath (every M lifts the pen), curves and arcs flattened to
 * segments about `step` long. Takes all of M L H V C S Q T A Z, absolute and relative.
 */
export function flattenPath(d: string, step = 3): XY[][] {
  const tokens = d.match(/[MmLlHhVvCcSsQqTtAaZz]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g) ?? [];
  const lines: XY[][] = [];
  let line: XY[] | null = null;
  let i = 0;
  let command = "";
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;
  /** The last control point of a C/S or Q/T, for the reflection S and T make. */
  let cubic: XY | null = null;
  let quad: XY | null = null;

  const next = () => {
    const t = tokens[i];
    if (t === undefined || isCommand(t)) throw new Error(`path: ${command} needs more numbers`);
    i++;
    return Number(t);
  };
  const to = (px: number, py: number) => {
    if (!line) throw new Error("path: draw commands come after an M");
    line.push([px, py]);
  };
  const lineTo = (px: number, py: number) => {
    to(px, py);
    x = px;
    y = py;
  };

  while (i < tokens.length) {
    if (isCommand(tokens[i]!)) command = tokens[i++]!;
    else if (!command) throw new Error("path: starts with M");
    const rel = command === command.toLowerCase();
    const ox = rel ? x : 0;
    const oy = rel ? y : 0;
    const C = command.toUpperCase();
    if (C !== "C" && C !== "S") cubic = null;
    if (C !== "Q" && C !== "T") quad = null;
    switch (C) {
      case "M": {
        x = ox + next();
        y = oy + next();
        startX = x;
        startY = y;
        lines.push((line = [[x, y]]));
        command = rel ? "l" : "L"; // more pairs after an M are lines
        break;
      }
      case "L":
        lineTo(ox + next(), oy + next());
        break;
      case "H":
        lineTo(ox + next(), y);
        break;
      case "V":
        lineTo(x, oy + next());
        break;
      case "C":
      case "S": {
        const c1: XY = C === "C" ? [ox + next(), oy + next()] : cubic ? [2 * x - cubic[0], 2 * y - cubic[1]] : [x, y];
        const c2: XY = [ox + next(), oy + next()];
        const end: XY = [ox + next(), oy + next()];
        const p0: XY = [x, y];
        const n = segments(p0, c1, c2, end, step);
        for (let k = 1; k <= n; k++) to(...bezier3(p0, c1, c2, end, k / n));
        [x, y] = end;
        cubic = c2;
        break;
      }
      case "Q":
      case "T": {
        const c: XY = C === "Q" ? [ox + next(), oy + next()] : quad ? [2 * x - quad[0], 2 * y - quad[1]] : [x, y];
        const end: XY = [ox + next(), oy + next()];
        const p0: XY = [x, y];
        const n = segments(p0, c, c, end, step);
        for (let k = 1; k <= n; k++) to(...bezier2(p0, c, end, k / n));
        [x, y] = end;
        quad = c;
        break;
      }
      case "A": {
        const rx = next();
        const ry = next();
        const rotation = next();
        const large = next() !== 0;
        const sweep = next() !== 0;
        const ex = ox + next();
        const ey = oy + next();
        for (const p of arc(x, y, rx, ry, rotation, large, sweep, ex, ey, step)) to(...p);
        x = ex;
        y = ey;
        break;
      }
      case "Z":
        lineTo(startX, startY);
        command = ""; // numbers after a Z need a command first
        break;
      default:
        throw new Error(`path: unknown command ${command}`);
    }
  }
  return lines;
}

function segments(p0: XY, c1: XY, c2: XY, p1: XY, step: number): number {
  const d = (a: XY, b: XY) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  const length = (d(p0, c1) + d(c1, c2) + d(c2, p1) + d(p0, p1)) / 2;
  return Math.max(2, Math.min(400, Math.ceil(length / step)));
}

function bezier3(p0: XY, c1: XY, c2: XY, p1: XY, t: number): XY {
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const c = 3 * u * t * t;
  const d = t * t * t;
  return [a * p0[0] + b * c1[0] + c * c2[0] + d * p1[0], a * p0[1] + b * c1[1] + c * c2[1] + d * p1[1]];
}

function bezier2(p0: XY, c: XY, p1: XY, t: number): XY {
  const u = 1 - t;
  return [u * u * p0[0] + 2 * u * t * c[0] + t * t * p1[0], u * u * p0[1] + 2 * u * t * c[1] + t * t * p1[1]];
}

/** An SVG arc from its endpoints (SVG 1.1, appendix F.6.5), as points after the start. */
function arc(x1: number, y1: number, rx: number, ry: number, rotation: number, large: boolean, sweep: boolean, x2: number, y2: number, step: number): XY[] {
  if (x1 === x2 && y1 === y2) return [];
  rx = Math.abs(rx);
  ry = Math.abs(ry);
  if (!rx || !ry) return [[x2, y2]];
  const phi = (rotation * Math.PI) / 180;
  const cos = Math.cos(phi);
  const sin = Math.sin(phi);
  const dx = (x1 - x2) / 2;
  const dy = (y1 - y2) / 2;
  const x1p = cos * dx + sin * dy;
  const y1p = -sin * dx + cos * dy;
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    rx *= Math.sqrt(lambda);
    ry *= Math.sqrt(lambda);
  }
  const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
  const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  let k = Math.sqrt(Math.max(0, num / den));
  if (large === sweep) k = -k;
  const cxp = (k * rx * y1p) / ry;
  const cyp = (-k * ry * x1p) / rx;
  const cx = cos * cxp - sin * cyp + (x1 + x2) / 2;
  const cy = sin * cxp + cos * cyp + (y1 + y2) / 2;
  const angle = (ux: number, uy: number, vx: number, vy: number) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const ux = (x1p - cxp) / rx;
  const uy = (y1p - cyp) / ry;
  const t1 = angle(1, 0, ux, uy);
  let dt = angle(ux, uy, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  else if (sweep && dt < 0) dt += 2 * Math.PI;
  const n = Math.max(2, Math.min(720, Math.ceil((Math.abs(dt) * Math.max(rx, ry)) / step)));
  const out: XY[] = [];
  for (let i = 1; i <= n; i++) {
    const t = t1 + (dt * i) / n;
    out.push([cx + rx * Math.cos(t) * cos - ry * Math.sin(t) * sin, cy + rx * Math.cos(t) * sin + ry * Math.sin(t) * cos]);
  }
  out[out.length - 1] = [x2, y2];
  return out;
}

export function length(line: XY[]): number {
  let total = 0;
  for (let i = 1; i < line.length; i++) total += Math.hypot(line[i]![0] - line[i - 1]![0], line[i]![1] - line[i - 1]![1]);
  return total;
}

/** One step of a hand: when (ms from the start), what, and where. */
export type Step =
  | { at: number; type: "cursor_moved" | "drag_started" | "drag_moved" | "drag_ended" | "clicked"; x: number; y: number }
  | { at: number; type: "pen"; color: string; width: number };

/** How often a hand's position is sampled, as pages sample it. */
const SAMPLE_MS = 25;

export interface Hand {
  /** How fast it draws a stroke of the given length, px/s; it travels between strokes faster. */
  speed: (length: number) => number;
  /** How long it waits before each stroke, ms. */
  gap: number;
  /** The most points a stroke keeps. */
  maxPoints: number;
}

/**
 * The steps that draw `strokes` from where the pointer is: it travels to each stroke, presses, moves
 * along it with a point every SAMPLE_MS and at every corner, and lets go.
 */
export function plan(strokes: { color: string; width: number; line: XY[] }[], from: XY, hand: Hand): Step[] {
  const { gap, maxPoints } = hand;
  const steps: Step[] = [];
  let at = 0;
  let [px, py] = from;
  for (const s of strokes) {
    const line = s.line.map(([x, y]): XY => [tenth(x), tenth(y)]);
    const [sx, sy] = line[0]!;
    const total = length(line);
    const speed = hand.speed(total);
    // The pointer travels to the stroke, faster than it draws, easing in and out.
    const travel = Math.hypot(sx - px, sy - py);
    const ms = travel < 1 ? 0 : Math.max(120, Math.min(900, (travel / (hand.speed(Infinity) * 2.5)) * 1000));
    for (let t = SAMPLE_MS; t < ms; t += SAMPLE_MS) {
      const k = t / ms;
      const e = k < 0.5 ? 2 * k * k : 1 - 2 * (1 - k) * (1 - k);
      steps.push({ at: at + t, type: "cursor_moved", x: tenth(px + (sx - px) * e), y: tenth(py + (sy - py) * e) });
    }
    at += ms + gap;
    steps.push({ at, type: "pen", color: s.color, width: s.width });
    if (line.length === 1 || total < 1) {
      steps.push({ at, type: "clicked", x: sx, y: sy });
      [px, py] = [sx, sy];
      at += 80;
      continue;
    }
    steps.push({ at, type: "drag_started", x: sx, y: sy });
    // A point every SAMPLE_MS of movement and at every corner; fewer, farther apart, on a long stroke.
    const every = Math.max((speed * SAMPLE_MS) / 1000, total / (maxPoints * 0.6));
    const corners = line.length < maxPoints * 0.3;
    let done = 0;
    let sampled = 0;
    /** How far along the line the last point is: points only go forward, in time too. */
    let last = 0;
    const point = (x: number, y: number, d: number, type: "drag_moved" | "drag_ended") => {
      if (type === "drag_moved" && d - last < 1.5) return;
      steps.push({ at: at + (Math.max(d, last) / speed) * 1000, type, x: tenth(x), y: tenth(y) });
      last = Math.max(d, last);
    };
    for (let i = 1; i < line.length; i++) {
      const [ax, ay] = line[i - 1]!;
      const [bx, by] = line[i]!;
      const seg = Math.hypot(bx - ax, by - ay);
      while (sampled + every <= done + seg) {
        sampled += every;
        const k = (sampled - done) / seg;
        point(ax + (bx - ax) * k, ay + (by - ay) * k, sampled, "drag_moved");
      }
      done += seg;
      if (i < line.length - 1 && corners) {
        const [cx, cy] = line[i + 1]!;
        const turn = Math.abs(Math.atan2((bx - ax) * (cy - by) - (by - ay) * (cx - bx), (bx - ax) * (cx - bx) + (by - ay) * (cy - by)));
        if (turn > 0.35) {
          // Pages paint a curve through the midpoints between points: points close on both sides of a
          // corner keep it sharp.
          const out = Math.hypot(cx - bx, cy - by);
          if (seg > 6) point(bx - ((bx - ax) / seg) * 3, by - ((by - ay) / seg) * 3, done - 3, "drag_moved");
          point(bx, by, done, "drag_moved");
          if (out > 6) point(bx + ((cx - bx) / out) * 3, by + ((cy - by) / out) * 3, done + 3, "drag_moved");
        }
      }
    }
    const [ex, ey] = line[line.length - 1]!;
    point(ex, ey, total, "drag_ended");
    at += (total / speed) * 1000 + 60;
    [px, py] = [ex, ey];
  }
  return steps;
}
