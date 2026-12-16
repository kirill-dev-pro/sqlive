// How what a visitor does becomes rows. The server keeps a pen for each page, and one for each bot
// (bot.ts): both write the same rows, so pages cannot tell a bot from a person.
//
//   cursors  one row per visitor: the pointer, the positions it went through since the last write, and
//            the stroke being drawn so far;
//   strokes  one row per finished stroke (a click is a stroke of one point);
//   events   a log of what visitors did (drag_started, each drag_moved, drag_ended, clicked, ...).

import type { LiveDatabase } from "../../src/index.ts";
import { EXTENT, MAX_POINTS, isColor, isWidth, type Point } from "./public/world.ts";

export const SCHEMA = `
  create table if not exists strokes (
    id     integer primary key autoincrement, -- never reused: the live query tells strokes apart by id
    client text not null,
    no     integer not null,
    color  text not null,
    width  integer not null,
    points text not null,   -- JSON [[x, y, t], ...]
    at     real not null    -- ms since the epoch
  );
  create table if not exists cursors (
    client text primary key,
    x      real not null,
    y      real not null,
    t      real,
    color  text not null,
    width  integer not null,
    no     integer not null default 0,
    stroke text,            -- JSON points of the stroke being drawn, null between strokes
    trail  text,            -- JSON [[x, y, t], ...] since the last write
    at     real not null
  );
  create table if not exists events (
    id     integer primary key autoincrement,
    type   text not null,
    data   text not null,   -- JSON
    client text,
    at     real not null
  );
`;

export interface Pen {
  x: number;
  y: number;
  t: number | null;
  color: string;
  width: number;
  no: number;
  stroke: Point[] | null;
  trail: Point[];
  dirty: boolean;
  seen: number;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const coord = (v: unknown) => {
  const n = num(v);
  return n === undefined ? undefined : Math.max(-EXTENT, Math.min(EXTENT, Math.round(n * 10) / 10));
};

export class Pens {
  readonly #db: LiveDatabase;
  readonly #pens = new Map<string, Pen>();
  #finished: { client: string; no: number; color: string; width: number; points: Point[] }[] = [];
  #logged: { client: string; type: string; data: Record<string, unknown> }[] = [];
  #left: string[] = [];
  /** Stroke numbers grow across restarts, so a stroke is never taken for one already shown. */
  #strokeNo = Date.now();
  /** Writes made, one transaction each. */
  commits = 0;

  constructor(db: LiveDatabase) {
    this.#db = db;
  }

  /** The pen of a visitor, made with the color and width their page has. */
  pen(client: string, spec?: { color?: unknown; width?: unknown }): Pen {
    let p = this.#pens.get(client);
    if (!p) {
      const color = isColor(spec?.color) ? spec.color : "blue";
      const width = isWidth(spec?.width) ? spec.width : 8;
      this.#pens.set(client, (p = { x: 0, y: 0, t: null, color, width, no: 0, stroke: null, trail: [], dirty: false, seen: Date.now() }));
    }
    return p;
  }

  #log(client: string, type: string, data: Record<string, unknown>) {
    this.#logged.push({ client, type, data });
  }

  #finish(client: string, p: Pen) {
    if (!p.stroke) return;
    this.#finished.push({ client, no: p.no, color: p.color, width: p.width, points: p.stroke });
    p.stroke = null;
    p.dirty = true;
  }

  /** One thing a visitor did; it goes out with the next flush(). */
  take(client: string, type: string, data: Record<string, unknown>) {
    const p = this.pen(client);
    p.seen = Date.now();
    if (type === "left") {
      this.#finish(client, p);
      this.#pens.delete(client);
      this.#left.push(client);
      return;
    }
    if (type === "color_changed") {
      if (isColor(data.color) && data.color !== p.color) {
        p.color = data.color;
        p.dirty = true;
        this.#log(client, type, { color: data.color });
      }
      return;
    }
    if (type === "width_changed") {
      if (isWidth(data.width) && data.width !== p.width) {
        p.width = data.width;
        p.dirty = true;
        this.#log(client, type, { width: data.width });
      }
      return;
    }
    const x = coord(data.x);
    const y = coord(data.y);
    const t = num(data.t);
    if (x === undefined || y === undefined || t === undefined) return;
    p.x = x;
    p.y = y;
    p.t = t;
    p.trail.push([x, y, t]);
    if (p.trail.length > 200) p.trail.splice(0, p.trail.length - 200);
    p.dirty = true;
    switch (type) {
      case "drag_started":
        this.#finish(client, p);
        p.no = ++this.#strokeNo;
        p.stroke = [[x, y, t]];
        this.#log(client, type, { x, y, color: p.color, width: p.width });
        break;
      case "drag_moved":
        if (p.stroke && p.stroke.length < MAX_POINTS) {
          p.stroke.push([x, y, t]);
          this.#log(client, type, { x, y });
        }
        break;
      case "drag_ended":
        if (p.stroke) {
          const last = p.stroke[p.stroke.length - 1]!;
          if (last[0] !== x || last[1] !== y) p.stroke.push([x, y, t]);
          this.#finish(client, p);
          this.#log(client, type, { x, y });
        }
        break;
      case "clicked":
        this.#finish(client, p);
        p.no = ++this.#strokeNo;
        this.#finished.push({ client, no: p.no, color: p.color, width: p.width, points: [[x, y, t]] });
        this.#log(client, type, { x, y, color: p.color, width: p.width });
        break;
    }
  }

  /** Writes everything taken since the last flush in one transaction: one commit for live queries. */
  flush() {
    const dirty = [...this.#pens].filter(([, p]) => p.dirty);
    if (!dirty.length && !this.#finished.length && !this.#logged.length && !this.#left.length) return;
    const db = this.#db;
    const now = Date.now();
    db.transaction(() => {
      for (const [client, p] of dirty) {
        db.run(
          `insert into cursors (client, x, y, t, color, width, no, stroke, trail, at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           on conflict (client) do update set x = excluded.x, y = excluded.y, t = excluded.t, color = excluded.color,
             width = excluded.width, no = excluded.no, stroke = excluded.stroke, trail = excluded.trail, at = excluded.at`,
          client, p.x, p.y, p.t, p.color, p.width, p.no, p.stroke && JSON.stringify(p.stroke), JSON.stringify(p.trail), now,
        );
        p.trail = [];
        p.dirty = false;
      }
      for (const s of this.#finished) {
        db.run("insert into strokes (client, no, color, width, points, at) values (?, ?, ?, ?, ?, ?)", s.client, s.no, s.color, s.width, JSON.stringify(s.points), now);
      }
      for (const e of this.#logged) db.run("insert into events (type, data, client, at) values (?, ?, ?, ?)", e.type, JSON.stringify(e.data), e.client, now);
      for (const c of this.#left) db.run("delete from cursors where client = ?", c);
    });
    this.commits++;
    this.#finished = [];
    this.#logged = [];
    this.#left = [];
  }

  /**
   * Lets go of the pens idle for `ms` and not drawing: their cursors go with the next flush. A stroke
   * nothing has come for in `strokeMs` ends where it is, so that a lost drag_ended leaves no stroke
   * being drawn forever.
   */
  prune(ms: number, strokeMs = 5000) {
    const now = Date.now();
    for (const [client, p] of this.#pens) {
      if (p.stroke && now - p.seen > strokeMs) {
        this.#finish(client, p);
        this.#log(client, "drag_ended", { x: p.x, y: p.y });
      } else if (!p.stroke && now - p.seen > ms) this.take(client, "left", {});
    }
  }

  /** The board was cleared: strokes in progress go with it, and will not become rows. */
  dropStrokes() {
    for (const p of this.#pens.values())
      if (p.stroke) {
        p.stroke = null;
        p.dirty = true;
      }
  }
}
