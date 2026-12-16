// Bots that draw on the board, so it is never empty and never drawn on alone.
//
// The board is cleared every few minutes (five by default). Once it is clear, two or three bots come in
// and draw a picture together (scenes.ts), each its own part, at a hand's pace, and the picture stays
// up, with whatever people add to it, until the next clear. And when a person starts to draw after a
// quiet spell, a bot comes to draw something small beside them (respond()).
//
// A bot is a pen like a page's (pens.ts): its pointer and strokes go into `cursors` and `strokes`, and
// pages see it come out of SQLite through the live queries like anyone else. Nothing else marks it.

import { randomUUID } from "node:crypto";
import { MAX_POINTS } from "./public/world.ts";
import type { Pens } from "./pens.ts";
import { DOODLES, SCALE, SCENES, type Thing } from "./scenes.ts";
import { flattenPath, plan, type Hand, type Step, type XY } from "./shapes.ts";

export interface BotOptions {
  /** Whether anyone is watching: no picture starts, and the board is not cleared, for an empty room. */
  watching(): boolean;
  /** Whether a person is drawing, or drew a moment ago: the board is not cleared under them. */
  busy(): boolean;
  /** Whether the board has no strokes. */
  empty(): boolean;
  /** How much is drawn within `r` of a point, as a count of points. */
  crowd(): (x: number, y: number, r: number) => number;
  /** Clears the board; cleared() is called back once the live query sees it empty. */
  clear(): void;
  /** How often the board is cleared, ms. */
  clearEveryMs: number;
}

type Line = { color: string; width: number; line: XY[] };

interface Bot {
  client: string;
  steps: Step[];
  /** When its first step is, on performance.now(): its points carry times on this clock. */
  t0: number;
  i: number;
  /** Came to draw beside a person, rather than for a picture. */
  responder: boolean;
}

/** Where on the board a doodle may go: all of it but a margin. */
const AREA = { x: 340, y: 340 };

const rand = (a: number, b: number) => a + Math.random() * (b - a);
/** A thing's strokes as lines, `k` times as big as written, then moved down by each stroke's `dy`. */
const things = (t: Thing, k = 1): Line[] =>
  t.flatMap((s) => flattenPath(s.d).map((line) => ({ color: s.color, width: s.width, line: line.map(([x, y]): XY => [x * k, y * k + (s.dy ?? 0)]) })));

export class Bots {
  readonly #pens: Pens;
  readonly #o: BotOptions;
  readonly #active = new Map<string, Bot>();
  /** Every bot id lately, to tell their strokes from people's. */
  readonly #known = new Set<string>();
  #phase: "rest" | "draw" | "hold" = "rest";
  /** When the next picture may start, ms since the epoch. */
  #next = 0;
  /** When the board is next cleared, ms since the epoch. */
  #nextClear = 0;
  #scene = Math.floor(Math.random() * SCENES.length);
  #timers: NodeJS.Timeout[] = [];

  constructor(pens: Pens, options: BotOptions) {
    this.#pens = pens;
    this.#o = options;
  }

  isBot(client: string): boolean {
    return this.#known.has(client);
  }

  start() {
    const now = Date.now();
    // A board left from before stays up a while first.
    if (!this.#o.empty()) [this.#phase, this.#nextClear] = ["hold", now + this.#o.clearEveryMs / 2];
    else [this.#next, this.#nextClear] = [now + 2000, now + this.#o.clearEveryMs];
    this.#timers.push(setInterval(() => this.#play(), 20), setInterval(() => this.#schedule(), 500));
  }

  stop() {
    for (const t of this.#timers) clearInterval(t);
    this.#timers = [];
    for (const client of this.#active.keys()) this.#pens.take(client, "left", {});
    this.#active.clear();
  }

  /**
   * A person started to draw at `at`: a bot comes, a moment later, and draws one small thing where the
   * board is free nearby. On a board cleared a moment ago, no picture starts over the two of them.
   */
  respond(at: XY) {
    if (!this.#timers.length || [...this.#active.values()].some((b) => b.responder)) return;
    const doodle = things(DOODLES[Math.floor(Math.random() * DOODLES.length)]!);
    const [dx, dy] = this.#spot(at, doodle);
    const placed = doodle.map((l) => ({ ...l, line: l.line.map(([x, y]): XY => [x + dx, y + dy]) }));
    this.#enter(this.#script([placed], dx < 0 ? -1 : 1), rand(700, 1600), true);
    if (this.#phase === "rest") [this.#phase, this.#nextClear] = ["hold", Math.max(this.#nextClear, Date.now() + this.#o.clearEveryMs / 2)];
  }

  /** Where a doodle goes: near the person, not on them, where least is drawn, and whole on the board. */
  #spot([hx, hy]: XY, doodle: Line[]): XY {
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const { line } of doodle)
      for (const [x, y] of line) [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)];
    const crowd = this.#o.crowd();
    const r = Math.max(x1 - x0, y1 - y0) / 2 + 10;
    let best: XY = [0, 0];
    let score = Infinity;
    for (let x = -AREA.x - x0; x <= AREA.x - x1; x += 20)
      for (let y = -AREA.y - y0; y <= AREA.y - y1; y += 20) {
        const d = Math.hypot(x - hx, y - hy);
        if (d < r + 60) continue; // not on top of what the person is drawing
        const s = crowd(x, y, r) * 4 + Math.abs(d - (r + 140)) / 15 + Math.random() * 3;
        if (s < score) [score, best] = [s, [x, y]];
      }
    return best;
  }

  /**
   * The board went empty, cleared by the bots or by anyone else (clear.ts, sqlite3): the next clear is
   * a full period away, and a new picture starts in a moment, unless one is being drawn.
   */
  cleared() {
    const now = Date.now();
    this.#nextClear = now + this.#o.clearEveryMs;
    if (this.#phase === "hold") [this.#phase, this.#next] = ["rest", now + 2500];
  }

  /** The schedule: clear the board on time, then draw a picture on it, then leave it be till the next clear. */
  #schedule() {
    const now = Date.now();
    if (this.#phase === "draw") {
      if (!this.#active.size) this.#phase = "hold";
    } else if (this.#phase === "hold") {
      // On time, but not under a pen: not while a bot draws, nor a person, unless they keep at it 30 s past the time.
      if (now >= this.#nextClear && !this.#active.size && (!this.#o.busy() || now >= this.#nextClear + 30_000)) {
        if (this.#o.empty()) this.cleared();
        else {
          this.#o.clear();
          this.#nextClear = now + 5000; // until cleared() says it is done
        }
      }
    } else if (now >= this.#next && !this.#active.size && this.#o.watching()) this.#draw(); // a picture is for someone to see
  }

  /** Two or three bots, each with its share of the next picture's things. */
  #draw() {
    const scene = SCENES[this.#scene++ % SCENES.length]!;
    const count = Math.min(scene.things.length, Math.random() < 0.4 ? 3 : 2);
    const shares: Line[][][] = Array.from({ length: count }, () => []);
    scene.things.forEach((thing, i) => shares[i % count]!.push(things(thing, SCALE)));
    shares.forEach((parts, k) => this.#enter(this.#script(parts, Math.random() < 0.5 ? -1 : 1), k * rand(700, 2200), false));
    this.#phase = "draw";
    // A picture for someone who came to an empty room long after the last clear stays its full time.
    this.#nextClear = Math.max(this.#nextClear, Date.now() + this.#o.clearEveryMs - 2500);
  }

  #enter(steps: Step[], delay: number, responder: boolean) {
    const client = randomUUID().slice(0, 24); // as a page's id looks
    this.#known.add(client);
    if (this.#known.size > 200) this.#known.delete(this.#known.values().next().value!);
    this.#active.set(client, { client, steps, t0: performance.now() + delay, i: 0, responder });
  }

  /** What one bot does: comes in from a side, draws its parts with a pause between them, wanders off. */
  #script(parts: Line[][], side: number): Step[] {
    const pace = rand(420, 600);
    const hand: Hand = {
      // Long lines fast, small things slowly, as a hand draws them.
      speed: (len) => Math.max(200, Math.min(pace, len / 1.1)),
      gap: rand(120, 320),
      maxPoints: MAX_POINTS,
    };
    let at = 0;
    let pos: XY = [side * rand(420, 480), rand(-180, 180)];
    const steps: Step[] = [{ at, type: "cursor_moved", x: pos[0], y: pos[1] }];
    const append = (more: Step[]) => {
      for (const s of more) steps.push({ ...s, at: at + s.at });
      at = steps[steps.length - 1]!.at;
      const last = steps.findLast((s): s is Exclude<Step, { type: "pen" }> => s.type !== "pen");
      if (last) pos = [last.x, last.y];
    };
    for (const lines of parts) {
      append(plan(lines, pos, hand));
      append(this.#idle(pos, rand(500, 1600)));
    }
    append(this.#idle(pos, rand(600, 1400)));
    return steps;
  }

  /** The pointer drifting a little while its bot looks at the picture. */
  #idle([x, y]: XY, ms: number): Step[] {
    const steps: Step[] = [];
    const [dx, dy] = [rand(-40, 40), rand(-30, 30)];
    for (let t = 40; t <= ms; t += 40) {
      const k = t / ms;
      const e = k < 0.5 ? 2 * k * k : 1 - 2 * (1 - k) * (1 - k);
      steps.push({ at: t, type: "cursor_moved", x: Math.round((x + dx * e) * 10) / 10, y: Math.round((y + dy * e) * 10) / 10 });
    }
    return steps;
  }

  /** Hands every bot's steps that are due to its pen; the server writes them with everything else. */
  #play() {
    const now = performance.now();
    for (const bot of this.#active.values()) {
      for (; bot.i < bot.steps.length && bot.t0 + bot.steps[bot.i]!.at <= now; bot.i++) {
        const s = bot.steps[bot.i]!;
        if (s.type === "pen") {
          this.#pens.take(bot.client, "color_changed", { color: s.color });
          this.#pens.take(bot.client, "width_changed", { width: s.width });
        } else this.#pens.take(bot.client, s.type, { x: s.x, y: s.y, t: bot.t0 + s.at });
      }
      if (bot.i === bot.steps.length) {
        this.#pens.take(bot.client, "left", {});
        this.#active.delete(bot.client);
      }
    }
  }
}
