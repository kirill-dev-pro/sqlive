// The canvas's rules: the server checks every event a page sends against them, and every page draws by them.
// The server hands this file to pages with its types stripped, so both sides share one copy.
//
// The board is the rows of `strokes`, nothing else: a page shows exactly those rows, in id order, and
// the strokes being drawn right now on top of them. Strokes stay until the board is cleared.

/**
 * The board is a square BOARD units across with (0, 0) in the middle, y down. Every page scales it to
 * fit its canvas, so a phone and a wide window show the same board, whole. Points are in these units;
 * the server keeps them within EXTENT of the middle.
 */
export const BOARD = 800;
export const EXTENT = BOARD / 2;
/** The pen widths the toolbar offers. */
export const WIDTHS = [3, 8, 16] as const;
export const MIN_WIDTH = 1;
export const MAX_WIDTH = 24;
/** How often a page sends what its visitor did, and the server writes it all in one transaction. */
export const FLUSH_MS = 50;
/** The most points one stroke keeps. */
export const MAX_POINTS = 2000;
/**
 * Every stroke is see-through: what is under it shows, so nobody paints the board over. Strokes lie in
 * id order, the same on every page, so where they cross they mix the same everywhere.
 */
export const STROKE_ALPHA = 0.6;

export type ColorName = "ink" | "red" | "orange" | "gold" | "green" | "teal" | "sky" | "blue" | "purple";

export const COLORS: { name: ColorName; label: string; light: string; dark: string }[] = [
  { name: "ink", label: "Ink", light: "#1d1d1f", dark: "#ececec" },
  { name: "red", label: "Red", light: "#d92d20", dark: "#ff6b5e" },
  { name: "orange", label: "Orange", light: "#e07000", dark: "#ffab45" },
  { name: "gold", label: "Gold", light: "#e9a800", dark: "#ffcf4a" },
  { name: "green", label: "Green", light: "#16833d", dark: "#4fd17a" },
  { name: "teal", label: "Teal", light: "#0f8f86", dark: "#3fd3c3" },
  { name: "sky", label: "Sky", light: "#6cb6f0", dark: "#8fcbff" },
  { name: "blue", label: "Blue", light: "#1764d8", dark: "#5aa9ff" },
  { name: "purple", label: "Purple", light: "#7a3fe0", dark: "#b598ff" },
];

export function isColor(c: unknown): c is ColorName {
  return COLORS.some((x) => x.name === c);
}

export function isWidth(w: unknown): w is number {
  return Number.isInteger(w) && (w as number) >= MIN_WIDTH && (w as number) <= MAX_WIDTH;
}

export function colorOf(name: string, dark: boolean): string {
  const c = COLORS.find((x) => x.name === name) ?? COLORS[0]!;
  return dark ? c.dark : c.light;
}

/** What a page sends: where the pointer is, and what the visitor did. `t` is the page's own clock. */
export type InputEvent =
  | { type: "cursor_moved"; data: { x: number; y: number; t: number } }
  | { type: "drag_started" | "drag_moved" | "drag_ended" | "clicked"; data: { x: number; y: number; t: number } }
  | { type: "color_changed"; data: { color: ColorName } }
  | { type: "width_changed"; data: { width: number } }
  | { type: "left"; data: Record<string, never> };

/** A point as stored: where, and when on the clock of the page (or bot) that drew it. */
export type Point = [x: number, y: number, t: number];

/** A stroke on the board: one row of `strokes`. */
export interface BoardStroke {
  id: number;
  client: string;
  color: string;
  width: number;
  points: [x: number, y: number][];
}

/** A stroke being drawn now: what has come of a `cursors` row's `stroke` so far. */
export interface DrawingStroke {
  client: string;
  no: number;
  color: string;
  width: number;
  points: [x: number, y: number][];
}

/**
 * What changes the board, made by the server from changes to `strokes` and `cursors`. Every page gets
 * the same events in the same order, after the same snapshot, so every page holds the same board.
 */
export type DrawEvent =
  /** Someone started a stroke; its points follow as drag_moved, to play as the hand moved. */
  | { type: "drag_started"; client: string; no: number; color: string; width: number; x: number; y: number; t: number }
  | { type: "drag_moved"; client: string; x: number; y: number; t: number }
  /** A row of `strokes`, added or rewritten: the stroke as the board has it, whatever was played before. */
  | { type: "stroke"; id: number; client: string; no: number; color: string; width: number; points: Point[]; at: number }
  /** A stroke being drawn that will not become a row: the board was cleared under it. */
  | { type: "dropped"; client: string }
  /** Rows of `strokes` deleted. */
  | { type: "erased"; ids: number[] }
  /** Every row of `strokes` deleted. */
  | { type: "canvas_cleared" };

/** A visitor's pointer: id, where, pen, whether drawing, and the positions since the last frame as [x, y, t]. */
export type PeerFrame = [client: string, x: number, y: number, color: string, width: number, drawing: 0 | 1, trail: [number, number, number][]];

/** What the server streams to pages. A page gets `board` first, on every (re)connection. */
export type Frame =
  | { kind: "board"; now: number; strokes: BoardStroke[]; drawing: DrawingStroke[] }
  | { kind: "batch"; now: number; events: DrawEvent[] }
  | { kind: "cursors"; cursors: PeerFrame[]; gone: string[] }
  | { kind: "log"; lines: [type: string, data: Record<string, unknown>][] }
  | { kind: "status"; viewers: number; sqlite: string; sqlive: string; runtime: string; runs: number; skipped: number; commits: number };
