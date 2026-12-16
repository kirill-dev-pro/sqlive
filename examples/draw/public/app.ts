// The page: paints the board the server streams (all of it out of SQLite, through live queries), sends
// what this visitor does, and shows the live query on `events` as a terminal.
//
// The board is the rows of `strokes`: the server sends them all when the page connects, then every
// change, so every page holds the same board. Strokes being drawn play as they come, on the clock of
// the page (or bot) drawing them and a little behind, so they move as the hand did rather than in the
// server's 50 ms steps; when one is finished, its row replaces what was played. This visitor's own
// strokes show at once and stay only if the server writes them: the row replaces the copy, or, if no
// row comes, the copy goes.
//
// The canvas is square and shows the whole board, scaled: points are board units, not pixels.

import {
  BOARD,
  COLORS,
  FLUSH_MS,
  MAX_POINTS,
  STROKE_ALPHA,
  WIDTHS,
  colorOf,
  isColor,
  isWidth,
  type ColorName,
  type DrawEvent,
  type Frame,
  type InputEvent,
  type PeerFrame,
} from "./world.ts";

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const canvas = $<HTMLCanvasElement>("#canvas");
const wrap = $<HTMLElement>("#canvas-wrap");
const ctx = canvas.getContext("2d")!;
const hint = $<HTMLElement>("#hint");
const offline = $<HTMLElement>("#offline");

const clientId = (crypto.randomUUID?.() ?? Math.random().toString(36).slice(2)).replace(/[^\w-]/g, "").slice(0, 24);

// ?app shows the toolbar and the board alone (the site embeds it so).
const params = new URLSearchParams(location.search);
if (params.has("app")) document.documentElement.classList.add("app");

// Every pointer has a name beside it. A visitor's (and a bot's: it has an id like a visitor's) comes from
// its id, so each page gives the same id the same name without anyone storing it; an id that is a name
// already ("Ada": the bots of a recording) is its own.
const ADJECTIVES = ["Brave", "Bold", "Bouncy", "Breezy", "Calm", "Chill", "Clever", "Cosmic", "Cozy", "Curious", "Daring", "Dizzy", "Eager", "Fancy", "Frosty", "Fuzzy", "Gentle", "Groovy", "Happy", "Humble", "Jolly", "Lucky", "Mellow", "Merry", "Nimble", "Peppy", "Plucky", "Proud", "Quick", "Quiet", "Rapid", "Sleepy", "Snappy", "Sneaky", "Spry", "Sunny", "Swift", "Witty", "Zesty", "Zippy"];
const ANIMALS = ["Alpaca", "Axolotl", "Badger", "Beaver", "Bison", "Crane", "Dingo", "Falcon", "Fox", "Gecko", "Gibbon", "Hedgehog", "Heron", "Ibis", "Jaguar", "Kiwi", "Koala", "Lemur", "Llama", "Lynx", "Marmot", "Mole", "Moose", "Narwhal", "Newt", "Ocelot", "Otter", "Owl", "Panda", "Puffin", "Quokka", "Raccoon", "Seal", "Sloth", "Tapir", "Toucan", "Walrus", "Wombat", "Yak", "Zebra"];
function nameOf(client: string): string {
  if (/^[A-Z][a-z]{1,11}$/.test(client)) return client;
  let h = 0x811c9dc5; // FNV-1a
  for (let i = 0; i < client.length; i++) h = Math.imul(h ^ client.charCodeAt(i), 0x01000193) >>> 0;
  return `${ADJECTIVES[h % ADJECTIVES.length]} ${ANIMALS[(h >>> 16) % ANIMALS.length]}`;
}
const myName = nameOf(clientId);
// The page this board is embedded in shows who the visitor is: told when the board loads, and when it asks.
const tellParent = () => parent !== window && parent.postMessage({ type: "sqlive:me", name: myName }, location.origin);
tellParent();
addEventListener("message", (e) => e.origin === location.origin && e.data?.type === "sqlive:who" && tellParent());

// ---- The pen -------------------------------------------------------------------------------------

const read = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const save = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    // a private window: the pen resets on reload
  }
};
let color: ColorName = isColor(read("draw.color")) ? (read("draw.color") as ColorName) : "blue";
let width = isWidth(Number(read("draw.width"))) ? Number(read("draw.width")) : 8;

const darkQuery = matchMedia("(prefers-color-scheme: dark)");
let dark = darkQuery.matches;
darkQuery.addEventListener("change", (e) => {
  dark = e.matches;
  renderToolbar();
  repaintBoard();
});

const colorButtons = COLORS.map((c) => {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "swatch";
  b.title = c.label;
  b.setAttribute("aria-label", c.label);
  b.append(document.createElement("i"));
  b.addEventListener("pointerdown", (e) => e.preventDefault()); // keep focus off the button, so D still draws
  b.addEventListener("click", () => pickColor(c.name));
  $("#colors").append(b);
  return b;
});
const widthButtons = WIDTHS.map((w) => {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "size";
  b.title = `${w}px`;
  b.setAttribute("aria-label", `${w}px`);
  const dot = b.appendChild(document.createElement("i"));
  dot.style.width = dot.style.height = `${Math.max(4, w)}px`;
  b.addEventListener("pointerdown", (e) => e.preventDefault());
  b.addEventListener("click", () => pickWidth(w));
  $("#widths").append(b);
  return b;
});

function renderToolbar() {
  COLORS.forEach((c, i) => {
    const b = colorButtons[i]!;
    b.style.setProperty("--c", dark ? c.dark : c.light);
    b.setAttribute("aria-pressed", String(c.name === color));
  });
  WIDTHS.forEach((w, i) => widthButtons[i]!.setAttribute("aria-pressed", String(w === width)));
  $("#widths").style.setProperty("--pen", colorOf(color, dark));
}

function pickColor(c: ColorName) {
  if (c === color) return;
  color = c;
  save("draw.color", c);
  send({ type: "color_changed", data: { color: c } });
  renderToolbar();
}

function pickWidth(w: number) {
  if (w === width) return;
  width = w;
  save("draw.width", String(w));
  send({ type: "width_changed", data: { width: w } });
  renderToolbar();
}

renderToolbar();

// ---- The board -------------------------------------------------------------------------------------

/** A point, and when it shows: `due` on this page's clock. */
type Pt = { x: number; y: number; due: number };
interface Stroke {
  color: string;
  width: number;
  points: Pt[];
  /** When its last point shows. */
  until: number;
}
interface Peer {
  color: string;
  width: number;
  drawing: boolean;
  x: number;
  y: number;
  /** Positions still to play, oldest first; the first is where the cursor last was. */
  queue: Pt[];
}

/** The rows of `strokes` by id, kept in id order: the board. */
let board = new Map<number, Stroke>();
/** Others' strokes being drawn, by visitor, with the number of the stroke. */
const drawing = new Map<string, Stroke & { no: number }>();
/** This visitor's strokes the server has not written yet, by the time of their first point. */
const pending = new Map<number, Stroke & { sent: number }>();
const peers = new Map<string, Peer>();
/** This visitor's stroke in progress: `start` until it moves (a click otherwise); `t0` names it. */
let mine: { stroke: Stroke; t0: number; start: { x: number; y: number; t: number } | null; pointerId: number | null; byKey: boolean } | null = null;
/** How long an own stroke waits for its row before it goes: the server never wrote it. */
const PENDING_MS = 8000;

const stroke = (color: string, width: number, points: Pt[]): Stroke => ({ color, width, points, until: Math.max(0, ...points.map((p) => p.due)) });

/** How far behind each visitor's own clock their points play, so they play smoothly. */
const DELAY = 150;
const clocks = new Map<string, number>();
function dueOf(client: string, t: number, now: number): number {
  const want = now - t + DELAY;
  let offset = clocks.get(client);
  // A new visitor, or one whose points come much later or earlier than they did: play from now.
  if (offset === undefined || want - offset > 500 || offset - want > 3000) clocks.set(client, (offset = want));
  return t + offset;
}

/** Puts a row on the board in its place by id: a row rewritten keeps its place, a new one goes on top. */
function setRow(id: number, s: Stroke) {
  const top = [...board.keys()].at(-1) ?? 0;
  if (board.has(id) || id > top) board.set(id, s);
  else board = new Map([...board, [id, s] as const].sort((a, b) => a[0] - b[0]));
  if (id <= layerTop) repaintBoard();
}

function eraseRows(ids: number[]) {
  for (const id of ids) if (board.delete(id) && id <= layerTop) repaintBoard();
}

function apply(e: DrawEvent, now: number, serverNow: number) {
  switch (e.type) {
    case "canvas_cleared":
      board.clear();
      drawing.clear();
      pending.clear();
      mine = null;
      repaintBoard();
      return;
    case "erased":
      eraseRows(e.ids);
      return;
    case "dropped":
      drawing.delete(e.client);
      return;
    case "drag_started":
      if (e.client === clientId) return; // this page paints its own
      drawing.set(e.client, { ...stroke(e.color, e.width, [{ x: e.x, y: e.y, due: dueOf(e.client, e.t, now) }]), no: e.no });
      return;
    case "drag_moved": {
      const s = e.client === clientId ? undefined : drawing.get(e.client);
      if (!s) return;
      const due = dueOf(e.client, e.t, now);
      s.points.push({ x: e.x, y: e.y, due });
      s.until = Math.max(s.until, due);
      return;
    }
    case "stroke": {
      // The row as the board has it, in place of what was played of it, which keeps its timing.
      const own = e.client === clientId;
      const played = own ? undefined : drawing.get(e.client);
      const same = played?.no === e.no ? played : undefined;
      if (same) drawing.delete(e.client);
      if (own && e.points[0]) pending.delete(e.points[0][2]);
      const fresh = !own && serverNow - e.at < 2000;
      setRow(e.id, stroke(e.color, e.width, e.points.map(([x, y, t], i) => ({ x, y, due: same?.points[i]?.due ?? (fresh ? dueOf(e.client, t, now) : 0) }))));
      return;
    }
  }
}

/** The board as the server has it now: everything before it goes, but this visitor's own strokes. */
function applyBoard(f: Extract<Frame, { kind: "board" }>) {
  board = new Map(f.strokes.map((s) => [s.id, stroke(s.color, s.width, s.points.map(([x, y]) => ({ x, y, due: 0 })))]));
  drawing.clear();
  for (const d of f.drawing) {
    if (d.client !== clientId) drawing.set(d.client, { ...stroke(d.color, d.width, d.points.map(([x, y]) => ({ x, y, due: 0 }))), no: d.no });
  }
  repaintBoard();
}

function applyCursors(frames: PeerFrame[], gone: string[], now: number) {
  for (const [client, x, y, c, w, isDrawing, trail] of frames) {
    if (client === clientId) continue;
    let p = peers.get(client);
    if (!p) peers.set(client, (p = { color: c, width: w, drawing: false, x, y, queue: [] }));
    p.color = c;
    p.width = w;
    p.drawing = isDrawing === 1;
    if (trail.length) for (const [tx, ty, t] of trail) p.queue.push({ x: tx, y: ty, due: dueOf(client, t, now) });
    else p.queue.push({ x, y, due: now });
  }
  for (const client of gone) {
    peers.delete(client);
    drawing.delete(client);
  }
}

/** Moves a cursor along its queue: between the last position it passed and the next. */
function stepPeer(p: Peer, now: number): boolean {
  const q = p.queue;
  while (q.length > 1 && q[1]!.due <= now) q.shift();
  const a = q[0];
  if (!a) return false;
  if (a.due > now) return true;
  const b = q[1];
  if (!b) {
    p.x = a.x;
    p.y = a.y;
    return false;
  }
  const k = (now - a.due) / Math.max(1, b.due - a.due);
  p.x = a.x + (b.x - a.x) * k;
  p.y = a.y + (b.y - a.y) * k;
  return true;
}

// ---- Painting ---------------------------------------------------------------------------------------

let cssWidth = 0;
let cssHeight = 0;
let dpr = 1;
/** CSS pixels per board unit. */
let scale = 1;
let frameRequested = false;

/**
 * The board's strokes up to `layerTop`, painted once: strokes stay until the board is cleared, and a
 * frame paints only what is newer or still playing. Anything that changes the strokes below
 * `layerTop` (a clear, an erase, a row rewritten, the size, the theme) paints it again.
 */
const layer = document.createElement("canvas");
const lctx = layer.getContext("2d")!;
let layerTop = 0;

function repaintBoard() {
  layerTop = -1;
  requestRender();
}

function resize() {
  const r = wrap.getBoundingClientRect();
  dpr = window.devicePixelRatio || 1;
  cssWidth = r.width;
  cssHeight = r.height;
  scale = Math.min(cssWidth, cssHeight) / BOARD;
  canvas.width = layer.width = Math.round(cssWidth * dpr);
  canvas.height = layer.height = Math.round(cssHeight * dpr);
  canvas.style.width = `${cssWidth}px`;
  canvas.style.height = `${cssHeight}px`;
  repaintBoard();
}
new ResizeObserver(resize).observe(wrap);

function requestRender() {
  if (frameRequested) return;
  frameRequested = true;
  requestAnimationFrame(render);
}

/** Board units from here on: the middle of the canvas is (0, 0), and the board fills it. */
function place(c: CanvasRenderingContext2D) {
  c.setTransform(dpr * scale, 0, 0, dpr * scale, (dpr * cssWidth) / 2, (dpr * cssHeight) / 2);
}

/** One stroke as one path, so where it crosses itself it is no darker. */
function paintStroke(c: CanvasRenderingContext2D, s: Stroke, count: number) {
  const pts = s.points;
  c.globalAlpha = STROKE_ALPHA;
  c.strokeStyle = c.fillStyle = colorOf(s.color, dark);
  if (count === 1) {
    c.beginPath();
    c.arc(pts[0]!.x, pts[0]!.y, s.width / 2, 0, Math.PI * 2);
    c.fill();
    return;
  }
  c.lineWidth = s.width;
  c.lineCap = "round";
  c.lineJoin = "round";
  c.beginPath();
  c.moveTo(pts[0]!.x, pts[0]!.y);
  // Through the midpoints, with each point as a control: a smooth line through a hand's samples.
  for (let i = 1; i < count - 1; i++) {
    const p = pts[i]!;
    const q = pts[i + 1]!;
    c.quadraticCurveTo(p.x, p.y, (p.x + q.x) / 2, (p.y + q.y) / 2);
  }
  c.lineTo(pts[count - 1]!.x, pts[count - 1]!.y);
  c.stroke();
}

/** Paints as much of a stroke as has played; says whether more is to come. */
function paintPlaying(s: Stroke, now: number): boolean {
  let count = s.points.length;
  while (count > 0 && s.points[count - 1]!.due > now) count--;
  if (count > 0) paintStroke(ctx, s, count);
  return count < s.points.length;
}

/** A pointer, sized in pixels: as big on a phone as on a wide window. */
function paintPeer(p: Peer) {
  const r = Math.max(4, (p.width * scale) / 2 + 1.5) / scale;
  const c = colorOf(p.color, dark);
  ctx.globalAlpha = 1;
  ctx.beginPath();
  ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
  if (p.drawing) {
    ctx.fillStyle = c;
    ctx.fill();
  } else {
    ctx.fillStyle = dark ? "rgba(20,20,24,0.65)" : "rgba(255,255,255,0.75)";
    ctx.fill();
    ctx.lineWidth = 2 / scale;
    ctx.strokeStyle = c;
    ctx.stroke();
  }
}

/** A pointer's name on a dark tag beside it, in pixels: below and to the right, or the other way by an edge. */
function paintName(name: string, p: Peer) {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalAlpha = 1;
  ctx.font = "600 11.5px ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif";
  const w = ctx.measureText(name).width;
  const px = cssWidth / 2 + p.x * scale;
  const py = cssHeight / 2 + p.y * scale;
  const x = px + 9 + w + 26 > cssWidth - 4 ? px - 9 - (w + 26) : px + 9;
  const y = py + 7 + 19 > cssHeight - 4 ? py - 7 - 19 : py + 7;
  ctx.fillStyle = "rgba(22, 22, 26, 0.9)";
  ctx.beginPath();
  ctx.roundRect(x, y, w + 26, 19, 6);
  ctx.fill();
  ctx.fillStyle = colorOf(p.color, true);
  ctx.beginPath();
  ctx.arc(x + 9.5, y + 9.5, 3, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#fff";
  ctx.textBaseline = "middle";
  ctx.fillText(name, x + 17, y + 10);
}

function render() {
  frameRequested = false;
  const now = performance.now();
  let again = false;

  // The layer: the board's strokes in id order, as far as they have all played.
  if (layerTop < 0) {
    lctx.setTransform(1, 0, 0, 1, 0, 0);
    lctx.clearRect(0, 0, layer.width, layer.height);
    layerTop = 0;
  }
  place(lctx);
  const rest: Stroke[] = [];
  for (const [id, s] of board) {
    if (id <= layerTop) continue;
    if (!rest.length && s.until <= now) {
      paintStroke(lctx, s, s.points.length);
      layerTop = id;
    } else rest.push(s);
  }

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(layer, 0, 0);
  place(ctx);
  // Then the rest of the board, others' strokes being drawn, this visitor's waiting for their rows, its own.
  for (const s of rest) if (paintPlaying(s, now)) again = true;
  for (const s of drawing.values()) if (paintPlaying(s, now)) again = true;
  for (const [t0, s] of pending) {
    if (now - s.sent > PENDING_MS) pending.delete(t0);
    else {
      paintStroke(ctx, s, s.points.length);
      again = true; // to drop it, should no row come
    }
  }
  if (mine) paintStroke(ctx, mine.stroke, mine.stroke.points.length);
  for (const p of peers.values()) {
    if (stepPeer(p, now)) again = true;
    paintPeer(p);
  }
  for (const [client, p] of peers) paintName(nameOf(client), p);
  hint.hidden = board.size > 0 || drawing.size > 0 || !!mine || !connected;
  if (again) requestRender();
}

// ---- Drawing ----------------------------------------------------------------------------------------

let outbox: InputEvent[] = [];
function send(e: InputEvent) {
  outbox.push(e);
  if (outbox.length > 600) outbox.splice(0, outbox.length - 600);
}

const pointer = { x: 0, y: 0, inside: false };
let lastCursorAt = 0;
/** Points go out at most every MOVE_MS, as Kyber samples them: what others see is what this page drew. */
const MOVE_MS = 25;
let lastPointAt = 0;

/** Where on the board a pointer is, to a tenth of a unit. */
function at(e: { clientX: number; clientY: number }) {
  const r = canvas.getBoundingClientRect();
  const unit = (v: number) => Math.round((v / scale) * 10) / 10;
  return { x: unit(e.clientX - r.left - r.width / 2), y: unit(e.clientY - r.top - r.height / 2) };
}

function begin(x: number, y: number, pointerId: number | null, byKey: boolean) {
  if (mine) end();
  const t = performance.now();
  mine = { stroke: stroke(color, width, [{ x, y, due: 0 }]), t0: t, start: { x, y, t }, pointerId, byKey };
  requestRender();
}

function extend(x: number, y: number) {
  if (!mine) return;
  const pts = mine.stroke.points;
  const last = pts[pts.length - 1]!;
  if (Math.hypot(x - last.x, y - last.y) < 1.5 || pts.length >= MAX_POINTS) return;
  const t = performance.now();
  if (t - lastPointAt < MOVE_MS) return;
  lastPointAt = t;
  pts.push({ x, y, due: 0 });
  if (mine.start) {
    send({ type: "drag_started", data: mine.start });
    mine.start = null;
  }
  send({ type: "drag_moved", data: { x, y, t } });
  requestRender();
}

/** Ends this visitor's stroke where the pointer let go, which sampling may not have reached. */
function end(final?: { x: number; y: number }) {
  if (!mine) return;
  const pts = mine.stroke.points;
  let last = pts[pts.length - 1]!;
  if (mine.start) send({ type: "clicked", data: mine.start });
  else {
    if (final && (final.x !== last.x || final.y !== last.y) && pts.length < MAX_POINTS) pts.push((last = { x: final.x, y: final.y, due: 0 }));
    send({ type: "drag_ended", data: { x: last.x, y: last.y, t: performance.now() } });
  }
  // On the board once the server writes it: until then, a copy.
  pending.set(mine.t0, { ...mine.stroke, sent: performance.now() });
  mine = null;
  requestRender();
}

function hover(x: number, y: number) {
  const t = performance.now();
  if (t - lastCursorAt < 30) return;
  lastCursorAt = t;
  send({ type: "cursor_moved", data: { x, y, t } });
}

canvas.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  canvas.setPointerCapture(e.pointerId);
  const p = at(e);
  begin(p.x, p.y, e.pointerId, false);
});
canvas.addEventListener("pointermove", (e) => {
  const p = at(e);
  Object.assign(pointer, p, { inside: true });
  if (mine && (mine.byKey || mine.pointerId === e.pointerId)) {
    // Every sample the browser took since the last event, not just the last: smooth on fast hands.
    for (const c of e.getCoalescedEvents?.() ?? [e]) {
      const q = at(c);
      extend(q.x, q.y);
    }
  } else hover(p.x, p.y);
});
const release = (e: PointerEvent) => {
  if (mine && mine.pointerId === e.pointerId) end(at(e));
};
canvas.addEventListener("pointerup", release);
canvas.addEventListener("pointercancel", release);
canvas.addEventListener("pointerleave", () => (pointer.inside = false));

const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName));
addEventListener("keydown", (e) => {
  if (e.code !== "KeyD" || e.repeat || e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || !pointer.inside) return;
  e.preventDefault();
  begin(pointer.x, pointer.y, null, true);
});
addEventListener("keyup", (e) => {
  if (e.code === "KeyD" && mine?.byKey) end(pointer);
});
addEventListener("blur", () => end());

let posting = false;
setInterval(async () => {
  if (posting || !outbox.length) return;
  const events = outbox;
  outbox = [];
  posting = true;
  try {
    await fetch("/api/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId, pen: { color, width }, events }),
      keepalive: true,
    });
  } catch {
    // The server is gone: these strokes never reach the board, and their copies go from this page too.
  } finally {
    posting = false;
  }
}, FLUSH_MS);
addEventListener("pagehide", () => {
  navigator.sendBeacon("/api/events", JSON.stringify({ clientId, pen: { color, width }, events: [...outbox, { type: "left", data: {} }] }));
});

// ---- The terminal -------------------------------------------------------------------------------

const term = $<HTMLElement>("#term");
const out = $<HTMLElement>("#out");
const MAX_LINES = 400;

/** One value as Node's console.log prints it inside an object. */
function value(v: unknown): HTMLElement | string {
  const span = (cls: string, text: string) => Object.assign(document.createElement("span"), { className: cls, textContent: text });
  if (typeof v === "string") return span("s", `'${v}'`);
  if (typeof v === "number" || typeof v === "boolean" || v === null) return span("n", String(v));
  return JSON.stringify(v);
}

function logLines(lines: [string, Record<string, unknown>][]) {
  const stick = term.scrollTop + term.clientHeight >= term.scrollHeight - 30;
  const frag = document.createDocumentFragment();
  for (const [type, data] of lines) {
    const ln = document.createElement("div");
    ln.className = "ln";
    ln.append(Object.assign(document.createElement("span"), { className: "t", textContent: type }), " ");
    const entries = Object.entries(data);
    if (!entries.length) ln.append("{}");
    else {
      ln.append("{ ");
      entries.forEach(([k, v], i) => {
        if (i) ln.append(", ");
        ln.append(`${k}: `, value(v));
      });
      ln.append(" }");
    }
    frag.append(ln);
  }
  out.append(frag);
  while (out.childElementCount > MAX_LINES) out.firstElementChild!.remove();
  if (stick) term.scrollTop = term.scrollHeight;
}

for (const tab of document.querySelectorAll<HTMLButtonElement>(".tabs button")) {
  tab.addEventListener("click", () => {
    for (const t of document.querySelectorAll<HTMLButtonElement>(".tabs button")) t.setAttribute("aria-selected", String(t === tab));
    for (const panel of document.querySelectorAll<HTMLElement>("[data-panel]")) panel.hidden = panel.dataset.panel !== tab.dataset.tab;
    if (tab.dataset.tab === "out") term.scrollTop = term.scrollHeight;
  });
}

// ---- The stream ---------------------------------------------------------------------------------------

let connected = false;

function status(f: Extract<Frame, { kind: "status" }>) {
  $("#viewer-count").textContent = f.viewers.toLocaleString("en-US");
  $("#meta").textContent =
    `You are ${myName} · SQLite ${f.sqlite} · sqlive ${f.sqlive} · ${f.runtime} · ` +
    `${f.commits.toLocaleString("en-US")} commits, ${f.runs.toLocaleString("en-US")} live query runs`;
}

function handle(f: Frame) {
  const now = performance.now();
  switch (f.kind) {
    case "board":
      applyBoard(f);
      break;
    case "batch":
      for (const e of f.events) apply(e, now, f.now);
      break;
    case "cursors":
      applyCursors(f.cursors, f.gone, now);
      break;
    case "log":
      logLines(f.lines);
      return;
    case "status":
      status(f);
      return;
  }
  requestRender();
}

function connect() {
  const es = new EventSource("/api/stream");
  es.onopen = () => {
    connected = true;
    offline.hidden = true;
    requestRender();
  };
  es.onmessage = (m) => handle(JSON.parse(m.data as string) as Frame);
  es.onerror = () => {
    es.close();
    connected = false;
    offline.hidden = false;
    peers.clear();
    requestRender();
    setTimeout(connect, 1000);
  };
}
connect();
