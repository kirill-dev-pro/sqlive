// A canvas everyone draws on at once, on SQLite with sqlive.
//
// Pages send what their visitors do; every 50 ms the server writes it all in one transaction (see
// pens.ts): `cursors`, one row per visitor; `strokes`, one row per finished stroke; and `events`, a log
// of what visitors did, the newest 2,000 kept. Bots (bot.ts) draw through the same pens on a schedule,
// and clear the board between their pictures.
//
// The board is the rows of `strokes`, and every page holds the same board. A page that connects gets
// the rows the live query on `strokes` holds, and then, on the same stream, every change to them in the
// order the server saw it. A finished stroke reaches every page as its row, so whatever a page played
// of it before (point by point, out of `cursors`) ends up as the row has it. Nothing a page shows comes
// from what the server was sent, only out of SQLite: a write from anywhere (`node clear.ts`, the sqlite3
// shell) shows on every page too. The terminal beside the canvas is the live query `tail.ts` runs.
//
//   bun dev                                                                 (Bun)
//   node --disable-warning=ExperimentalWarning examples/draw/server.ts     (Node; or: npm run draw)
//
// In a terminal, the server shows the live query on `cursors` as a table (watch.ts); TUI=0 turns it off.
// CLEAR_EVERY sets how often, in seconds, the board is cleared (300); BOTS=0 keeps the bots away, and
// BOT_REPLY sets how long nobody must have drawn for a person who starts to get a bot beside them (120).
// SHOW=1 has eight named bots draw one picture and a wordmark (show.ts), for a recording.
// POLL_MS sets how often sqlive looks for commits made by other processes (its default: 5 ms under Bun);
// the server's own writes are seen at once either way.

import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import * as nodeModule from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LiveDatabase, type RowEvent } from "../../src/index.ts";
import { FLUSH_MS, isColor, isWidth, type BoardStroke, type DrawEvent, type DrawingStroke, type Frame, type PeerFrame, type Point } from "./public/world.ts";
import { Pens, SCHEMA } from "./pens.ts";
import { Bots } from "./bot.ts";
import { showCursors } from "./watch.ts";
import { startShow } from "./show.ts";

type BunGlobal = { version: string; Transpiler: new (options: { loader: "ts" }) => { transformSync(code: string): string } };
const bun = (globalThis as { Bun?: BunGlobal }).Bun;
/** The page's own TypeScript, with its types taken out: Node strips them, Bun transpiles. */
const stripTypes = nodeModule.stripTypeScriptTypes
  ? (code: string) => nodeModule.stripTypeScriptTypes(code, { mode: "strip" })
  : (code: string) => new bun!.Transpiler({ loader: "ts" }).transformSync(code);

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(here, "public");
/**
 * sqlive's own site (SITE=its directory), as sqlive.kcrz.dev runs it: its page at /, its docs at /docs, its files under /site/, and the
 * board alone at /board?app, for the site to embed. The board's own page (terminal and all) is not served then.
 */
const SITE = process.env.SITE ? path.resolve(process.env.SITE) : undefined;
const PORT = Number(process.env.PORT ?? 5180);
const HOST = process.env.HOST ?? "127.0.0.1";
const FILE = path.resolve(process.env.DB ?? path.join(here, "draw.db"));
const KEEP_EVENTS = 2000;
const CURSOR_IDLE_MS = 30_000;
const MAX_STREAMS = 500;
/** A board this full is cleared whatever the bots are doing: every page that opens gets all of it. */
const MAX_STROKES = 3000;
/** A person who starts to draw after this long with nobody drawing gets a bot drawing beside them. */
const REPLY_AFTER_MS = (Number(process.env.BOT_REPLY) || 120) * 1000;

const POLL_MS = Number(process.env.POLL_MS) || undefined;

const db = new LiveDatabase(FILE, { pollMs: POLL_MS });
db.exec(SCHEMA);
// Pens live in this process: a pointer, or a stroke half drawn, left by a server that stopped has no hand behind it.
db.exec("delete from cursors");
const versions = {
  sqlite: db.get<{ v: string }>("select sqlite_version() as v")!.v,
  sqlive: (JSON.parse(await readFile(path.join(here, "../../package.json"), "utf8")) as { version: string }).version,
  runtime: bun ? `Bun ${bun.version}` : `Node ${process.version}`,
};

// ---- What pages send, written every FLUSH_MS ---------------------------------------------------

const pens = new Pens(db);

/** Rate limits: per visitor a burst of 120 events, then 60 a second; per address ten times that, for tabs on one machine. */
const buckets = new Map<string, { tokens: number; at: number }>();
function take1(key: string, burst: number, perSecond: number): boolean {
  const now = Date.now();
  const b = buckets.get(key) ?? { tokens: burst, at: now };
  b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * perSecond);
  b.at = now;
  buckets.set(key, b);
  if (b.tokens < 1) return false;
  b.tokens--;
  return true;
}
function allow(ip: string, client: string): boolean {
  return take1(`ip:${ip}`, 1200, 600) && take1(`client:${client}`, 120, 60);
}

/** Clears the board: every stroke, and the strokes being drawn, which will not become rows. */
function clearBoard() {
  pens.dropStrokes();
  db.transaction(() => {
    db.run("delete from strokes");
    db.run("update cursors set stroke = null where stroke is not null");
    db.run("insert into events (type, data, client, at) values ('canvas_cleared', '{}', null, ?)", Date.now());
  });
}

// ---- What pages are sent, made from the live queries --------------------------------------------

interface StrokeRow {
  id: number;
  client: string;
  no: number;
  color: string;
  width: number;
  points: string;
  at: number;
}
interface CursorRow {
  client: string;
  x: number;
  y: number;
  t: number | null;
  color: string;
  width: number;
  no: number;
  stroke: string | null;
  trail: string | null;
  at: number;
}
interface EventRow {
  id: number;
  type: string;
  data: string;
}

const streams = new Set<http.ServerResponse>();
/** The terminal's last lines, for a page that opens now. */
const tail: [string, Record<string, unknown>][] = [];
/** Each row's points, read once: as stored, and as the board frame sends them. */
const parsed = new Map<number, { points: Point[]; xy: [number, number][] }>();
/** The strokes being drawn, as far as pages have them, by visitor. */
const drawingNow = new Map<string, { no: number; color: string; width: number; points: Point[] }>();
/** The last stroke of each visitor that became a row: its cursor row may show it a moment longer. */
const ended = new Map<string, number>();
/** When a person (not a bot) last drew, ms since the epoch. */
let lastHuman = 0;

const bots = new Bots(pens, {
  watching: () => streams.size > 0,
  busy: () => Date.now() - lastHuman < 8000,
  empty: () => strokes.data.length === 0,
  crowd: () => {
    // Points on the board and being drawn, counted in 20 px cells.
    const cells = new Map<string, number>();
    const add = (x: number, y: number) => {
      const k = `${Math.floor(x / 20)},${Math.floor(y / 20)}`;
      cells.set(k, (cells.get(k) ?? 0) + 1);
    };
    for (const row of strokes.data) for (const [x, y] of pointsOf(row).points) add(x, y);
    for (const d of drawingNow.values()) for (const [x, y] of d.points) add(x, y);
    return (x, y, r) => {
      let n = 0;
      for (let cx = Math.floor((x - r) / 20); cx <= Math.floor((x + r) / 20); cx++)
        for (let cy = Math.floor((y - r) / 20); cy <= Math.floor((y + r) / 20); cy++) n += cells.get(`${cx},${cy}`) ?? 0;
      return n;
    };
  },
  clear: clearBoard,
  clearEveryMs: (Number(process.env.CLEAR_EVERY) || 300) * 1000,
});

/** A person drew at (x, y): the first time in REPLY_AFTER_MS, a bot comes to draw beside them. */
function humanDrew(client: string, x: number, y: number) {
  if (bots.isBot(client)) return;
  const now = Date.now();
  if (now - lastHuman > REPLY_AFTER_MS) bots.respond([x, y]);
  lastHuman = now;
}

function broadcast(frame: Frame) {
  const text = `data: ${JSON.stringify(frame)}\n\n`;
  for (const res of streams) {
    if (res.writableLength > 4 << 20) {
      res.end(); // a page that does not read: it reconnects and gets the board again
      streams.delete(res);
    } else res.write(text);
  }
}

function sendBatch(events: DrawEvent[]) {
  if (events.length) broadcast({ kind: "batch", now: Date.now(), events });
}

/** Points as stored, or none: a row written by hand may hold anything. */
function readPoints(json: string | null): Point[] {
  try {
    const raw = JSON.parse(json ?? "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((p): Point[] =>
      Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) ? [[p[0] as number, p[1] as number, Number.isFinite(p[2]) ? (p[2] as number) : 0]] : [],
    );
  } catch {
    return [];
  }
}

function pointsOf(row: StrokeRow) {
  let p = parsed.get(row.id);
  if (!p) {
    const points = readPoints(row.points);
    parsed.set(row.id, (p = { points, xy: points.map(([x, y]): [number, number] => [x, y]) }));
  }
  return p;
}

/** The part of a stroke being drawn that pages do not have yet, as drag_started and drag_moved. */
function grow(out: DrawEvent[], client: string, no: number, color: string, width: number, points: Point[]) {
  let d = drawingNow.get(client);
  if (!d || d.no !== no) {
    const [x, y, t] = points[0]!;
    out.push({ type: "drag_started", client, no, color, width, x, y, t });
    drawingNow.set(client, (d = { no, color, width, points: [points[0]!] }));
    humanDrew(client, x, y);
  }
  for (let i = d.points.length; i < points.length; i++) {
    const [x, y, t] = points[i]!;
    out.push({ type: "drag_moved", client, x, y, t });
    d.points.push(points[i]!);
  }
}

/** A row of `strokes`, added or rewritten: it goes to pages whole, and ends what they played of it. */
function strokeRow(out: DrawEvent[], row: StrokeRow) {
  const { points } = pointsOf(row);
  if (!points.length) return; // not on any page's board either
  if (drawingNow.get(row.client)?.no === row.no) drawingNow.delete(row.client);
  ended.set(row.client, Math.max(row.no, ended.get(row.client) ?? 0));
  humanDrew(row.client, points[0]![0], points[0]![1]);
  out.push({ type: "stroke", id: row.id, client: row.client, no: row.no, color: row.color, width: row.width, points, at: row.at });
}

const strokes = db.watch<StrokeRow>("select id, client, no, color, width, points, at from strokes order by id", [], {
  key: (r) => r.id,
  onValue: (rows, events) => {
    const out: DrawEvent[] = [];
    const removed = events.filter((e) => e.kind === "removed").map((e) => e.row.id);
    if (removed.length) {
      for (const id of removed) parsed.delete(id);
      const before = rows.length - events.filter((e) => e.kind === "added").length + removed.length;
      if (removed.length === before) {
        // Every stroke went: the board was cleared, and the strokes being drawn go with it.
        drawingNow.clear();
        pens.dropStrokes();
        out.push({ type: "canvas_cleared" });
        bots.cleared();
      } else out.push({ type: "erased", ids: removed });
    }
    for (const e of events) {
      if (e.kind === "removed") continue;
      if (e.kind === "changed") parsed.delete(e.row.id);
      strokeRow(out, e.row);
    }
    sendBatch(out);
  },
});

function cursorFrame(row: CursorRow): PeerFrame {
  let trail: [number, number, number][] = [];
  try {
    trail = row.trail ? (JSON.parse(row.trail) as [number, number, number][]) : [];
  } catch {
    // keep the position alone
  }
  return [row.client, row.x, row.y, row.color, row.width, row.stroke ? 1 : 0, trail];
}

function cursorChanged(out: DrawEvent[], row: CursorRow) {
  const d = drawingNow.get(row.client);
  if (row.stroke && row.no > (ended.get(row.client) ?? 0)) {
    const points = readPoints(row.stroke);
    if (points.length) {
      grow(out, row.client, row.no, row.color, row.width, points);
      humanDrew(row.client, row.x, row.y);
    }
  }
  // The row no longer shows the stroke pages are playing: it became a row of `strokes` (the live query
  // on it says so in this same round), or it never will, and then it goes from every page.
  if (d && drawingNow.get(row.client) === d && (!row.stroke || row.no !== d.no)) {
    setImmediate(() => {
      if (drawingNow.get(row.client) !== d) return;
      drawingNow.delete(row.client);
      sendBatch([{ type: "dropped", client: row.client }]);
    });
  }
}

const cursors = db.watch<CursorRow>("select client, x, y, t, color, width, no, stroke, trail, at from cursors order by client", [], {
  key: (r) => r.client,
  onValue: (_rows, events: readonly RowEvent<CursorRow>[]) => {
    const out: DrawEvent[] = [];
    const moved: PeerFrame[] = [];
    const gone: string[] = [];
    for (const e of events) {
      if (e.kind === "removed") {
        gone.push(e.row.client);
        drawingNow.delete(e.row.client); // pages drop it with the pointer
      } else {
        cursorChanged(out, e.row);
        moved.push(cursorFrame(e.row));
      }
    }
    sendBatch(out);
    broadcast({ kind: "cursors", cursors: moved, gone });
  },
});

// The terminal: exactly what `node tail.ts` prints, from the same live query.
const log_ = db.watch<EventRow>("select id, type, data from events order by id", [], {
  key: (r) => r.id,
  onValue: (_rows, events) => {
    const lines: [string, Record<string, unknown>][] = [];
    for (const e of events) {
      if (e.kind !== "added") continue;
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(e.row.data) as Record<string, unknown>;
      } catch {
        data = { raw: e.row.data };
      }
      lines.push([e.row.type, data]);
    }
    if (!lines.length) return;
    tail.push(...lines);
    if (tail.length > 200) tail.splice(0, tail.length - 200);
    broadcast({ kind: "log", lines });
  },
});
for (const row of log_.data.slice(-200)) {
  try {
    tail.push([row.type, JSON.parse(row.data) as Record<string, unknown>]);
  } catch {
    tail.push([row.type, { raw: row.data }]);
  }
}

/** The board as it is now: what every page that has been here all along holds. */
function boardFrame(): Frame {
  const board: BoardStroke[] = [];
  for (const row of strokes.data) {
    const { xy } = pointsOf(row);
    if (xy.length) board.push({ id: row.id, client: row.client, color: row.color, width: row.width, points: xy });
  }
  const drawing: DrawingStroke[] = [...drawingNow].map(([client, d]) => ({
    client,
    no: d.no,
    color: d.color,
    width: d.width,
    points: d.points.map(([x, y]): [number, number] => [x, y]),
  }));
  return { kind: "board", now: Date.now(), strokes: board, drawing };
}

function statusFrame(): Frame {
  const s = db.stats;
  return { kind: "status", viewers: streams.size, ...versions, runs: s.runs, skipped: s.skippedByColumns + s.skippedByRows, commits: pens.commits };
}

// ---- Housekeeping -------------------------------------------------------------------------------

setInterval(() => pens.flush(), FLUSH_MS);
setInterval(() => {
  const now = Date.now();
  for (const [key, b] of buckets) if (now - b.at > 60_000) buckets.delete(key);
  pens.prune(CURSOR_IDLE_MS);
  db.transaction(() => {
    db.run("delete from events where id <= (select max(id) from events) - ?", KEEP_EVENTS);
    db.run("delete from cursors where at < ? and stroke is null", now - CURSOR_IDLE_MS);
  });
  if (strokes.data.length > MAX_STROKES) clearBoard();
}, 1000);
setInterval(() => broadcast(statusFrame()), 2000);
const SHOW = !!process.env.SHOW;
if (SHOW) startShow(pens, clearBoard, () => streams.size > 0);
else if (process.env.BOTS !== "0") bots.start();

// ---- HTTP ---------------------------------------------------------------------------------------

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".ts": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};
const stripped = new Map<string, { mtime: number; code: string }>();

/** The directory a path is served from, and the path within it. */
function locate(pathname: string): [string, string] {
  if (SITE) {
    if (pathname === "/" || pathname === "/index.html") return [SITE, "/index.html"];
    if (pathname === "/docs" || pathname === "/docs/") return [SITE, "/docs.html"];
    // What browsers and link previews ask for at the root.
    if (pathname === "/favicon.ico" || pathname === "/apple-touch-icon.png") return [SITE, pathname];
    if (pathname.startsWith("/site/")) return [SITE, pathname.slice("/site".length)];
    if (pathname === "/board") return [PUBLIC, "/index.html"];
  }
  return [PUBLIC, pathname === "/" ? "/index.html" : pathname];
}

async function serveFile(pathname: string, res: http.ServerResponse) {
  const [root, rest] = locate(pathname);
  const file = path.join(root, path.normalize(rest));
  if (!file.startsWith(root + path.sep)) return void res.writeHead(404).end();
  try {
    const info = await stat(file);
    let body: string | Buffer;
    if (file.endsWith(".ts")) {
      // The page's own TypeScript, with its types taken out: no build step.
      let s = stripped.get(file);
      if (!s || s.mtime !== info.mtimeMs) stripped.set(file, (s = { mtime: info.mtimeMs, code: stripTypes(await readFile(file, "utf8")) }));
      body = s.code;
    } else body = await readFile(file);
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
}

function openStream(req: http.IncomingMessage, res: http.ServerResponse) {
  if (streams.size >= MAX_STREAMS) return void res.writeHead(503).end();
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
  const write = (f: Frame) => res.write(`data: ${JSON.stringify(f)}\n\n`);
  // The board, and from here on every change to it: nothing runs in between, so nothing is missed or
  // sent twice. A page that reconnects gets the board again and drops whatever it had.
  write(boardFrame());
  write({ kind: "log", lines: tail.slice(-60) });
  // Where everyone's pointer is now; their old trails are history.
  write({ kind: "cursors", cursors: cursors.data.map((r) => [r.client, r.x, r.y, r.color, r.width, r.stroke ? 1 : 0, []] satisfies PeerFrame), gone: [] });
  streams.add(res);
  broadcast(statusFrame());
  const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
  req.on("close", () => {
    clearInterval(keepAlive);
    streams.delete(res);
    broadcast(statusFrame());
  });
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
      if (body.length > 64 * 1024) {
        reject(new Error("too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

async function takeEvents(req: http.IncomingMessage, res: http.ServerResponse) {
  let body: { clientId?: unknown; pen?: { color?: unknown; width?: unknown }; events?: unknown };
  try {
    body = JSON.parse(await readBody(req)) as typeof body;
  } catch {
    return void res.writeHead(400).end();
  }
  const client = typeof body.clientId === "string" && /^[\w-]{1,32}$/.test(body.clientId) ? body.clientId : undefined;
  if (!client || bots.isBot(client)) return void res.writeHead(400).end();
  const ip = req.socket.remoteAddress ?? "?";
  const pen = pens.pen(client, body.pen);
  if (body.pen) {
    // The pen the page has, without logging it: a change the visitor made comes as its own event.
    if (isColor(body.pen.color) && pen.color !== body.pen.color) (pen.color = body.pen.color), (pen.dirty = true);
    if (isWidth(body.pen.width) && pen.width !== body.pen.width) (pen.width = body.pen.width), (pen.dirty = true);
  }
  let limited = false;
  for (const e of (Array.isArray(body.events) ? body.events.slice(0, 120) : []) as { type?: unknown; data?: unknown }[]) {
    if (!e || typeof e.type !== "string" || !e.data || typeof e.data !== "object") continue;
    // What ends a stroke or a visit always gets through: a limit must not leave a pen down.
    if (e.type !== "drag_ended" && e.type !== "left" && !allow(ip, client)) {
      limited = true;
      continue;
    }
    pens.take(client, e.type, e.data as Record<string, unknown>);
  }
  res.writeHead(limited ? 429 : 204).end();
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "GET" && url.pathname === "/api/stream") return openStream(req, res);
  if (req.method === "GET" && url.pathname === "/api/health") {
    res.writeHead(200, { "content-type": "application/json" });
    return void res.end(JSON.stringify({ ok: true, strokes: strokes.data.length, viewers: streams.size }));
  }
  if (req.method === "POST" && url.pathname === "/api/events") return void takeEvents(req, res);
  if (SITE && req.method === "GET") {
    // The site shows the board alone; the page it once linked to as /demo is the site itself now.
    const to = url.pathname === "/board" && !url.searchParams.has("app") ? "/board?app" : url.pathname.replace(/\/$/, "") === "/demo" ? "/" : null;
    if (to) return void res.writeHead(302, { location: to }).end();
  }
  if (req.method === "GET") return void serveFile(url.pathname, res);
  res.writeHead(405).end();
});
let stopTerminal: (() => void) | undefined;
server.listen(PORT, HOST, () => {
  const url = `http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}`;
  const head = `sqlive draw · ${url} · SQLite ${versions.sqlite} · ${versions.runtime}`;
  if (process.stdout.isTTY && process.env.TUI !== "0") stopTerminal = showCursors(db, head);
  else {
    console.log(`Shared canvas on ${url}  (SQLite ${versions.sqlite}, ${versions.runtime}, ${FILE})`);
    console.log(`Tail it from another terminal:  ${bun ? "bun" : "node"} examples/draw/tail.ts`);
  }
});

function shutdown() {
  stopTerminal?.();
  bots.stop();
  pens.flush();
  for (const res of streams) res.end();
  server.close();
  db.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
