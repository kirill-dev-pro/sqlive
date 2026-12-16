// The live query on `cursors`, as a table in the terminal: every pointer on the canvas, its pen, and
// how many points the stroke it is drawing has so far. The server shows it in its own terminal (bun dev);
// run this to watch the same rows from another process:
//
//   bun examples/draw/watch.ts [path/to/draw.db]        (or: node examples/draw/watch.ts)

import path from "node:path";
import { fileURLToPath } from "node:url";
import { LiveDatabase } from "../../src/index.ts";
import { COLORS } from "./public/world.ts";

export const CURSORS = "SELECT client, color, width, x, y, stroke FROM cursors ORDER BY client";

interface Row {
  client: string;
  color: string;
  width: number;
  x: number;
  y: number;
  stroke: string | null;
}

const ESC = "\x1b[";
const dim = (s: string) => `${ESC}2m${s}${ESC}22m`;
function tint(color: string, s: string) {
  const c = COLORS.find((c) => c.name === color);
  if (!c) return s;
  const n = parseInt(c.dark.slice(1), 16);
  return `${ESC}38;2;${n >> 16};${(n >> 8) & 255};${n & 255}m${s}${ESC}39m`;
}

function pointsIn(stroke: string | null): number | null {
  if (!stroke) return null;
  try {
    const p = JSON.parse(stroke) as unknown;
    return Array.isArray(p) ? p.length : null;
  } catch {
    return null;
  }
}

const COLUMNS = [
  { name: "client", width: 8, right: false },
  { name: "color", width: 9, right: false },
  { name: "width", width: 5, right: true },
  { name: "x", width: 5, right: true },
  { name: "y", width: 5, right: true },
  { name: "pen", width: 4, right: false },
  { name: "points", width: 6, right: true },
] as const;

/** One line of cells: each padded to its column, then given its colour. */
function line(cells: { text: string; style?: (s: string) => string }[]) {
  return cells
    .map((c, i) => {
      const col = COLUMNS[i]!;
      const text = c.text.length > col.width ? c.text.slice(0, col.width) : c.text;
      const padded = col.right ? text.padStart(col.width) : text.padEnd(col.width);
      return ` ${c.style ? c.style(padded) : padded} `;
    })
    .join(dim("│"));
}

/** The rows as a table, at most `room` of them, with colour codes. */
export function table(rows: readonly Row[], room = Infinity): string[] {
  const out = [line(COLUMNS.map((c) => ({ text: c.name, style: dim }))), dim(COLUMNS.map((c) => "─".repeat(c.width + 2)).join("┼"))];
  for (const r of rows.slice(0, room)) {
    const n = pointsIn(r.stroke);
    out.push(
      line([
        { text: r.client },
        { text: `● ${r.color}`, style: (s) => tint(r.color, s) },
        { text: String(r.width) },
        { text: String(Math.round(r.x)) },
        { text: String(Math.round(r.y)) },
        { text: r.stroke ? "down" : "up", style: r.stroke ? undefined : dim },
        { text: n === null ? "NULL" : String(n), style: n === null ? dim : undefined },
      ]),
    );
  }
  if (rows.length > room) out.push(dim(` … ${rows.length - room} more`));
  return out;
}

/**
 * Shows the live query as a table under `head`, redrawn in place as its rows change: below the command
 * that started it, which stays in view. Returns what gives the terminal back, leaving the last table.
 */
export function showCursors(db: LiveDatabase, head: string): () => void {
  const out = process.stdout;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = 0;
  let drawn = 0;
  const draw = () => {
    timer = undefined;
    last = Date.now();
    const room = Math.max(1, (out.rows || 40) - 9);
    const lines = [head, "", dim(CURSORS), "", ...table(live.data, room)];
    // Back to where the last table began, then over it, line by line.
    const up = drawn > 1 ? `${ESC}${drawn - 1}A` : "";
    out.write(`${up}\r${lines.map((l) => `${l}${ESC}K`).join("\n")}${ESC}J`);
    drawn = lines.length;
  };
  // At most 30 redraws a second, however often the rows change.
  const schedule = () => void (timer ??= setTimeout(draw, Math.max(0, 33 - (Date.now() - last))));
  const live = db.watch<Row>(CURSORS, [], { key: (r) => r.client, onValue: schedule });
  out.write(`${ESC}?25l`);
  draw();
  out.on("resize", schedule);
  return () => {
    if (timer) clearTimeout(timer);
    out.off("resize", schedule);
    live.close();
    out.write(`\n${ESC}?25h`);
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "draw.db"));
  const db = new LiveDatabase(file);
  if (process.stdout.isTTY) {
    const stop = showCursors(db, `watching ${path.relative(process.cwd(), file) || file}`);
    process.on("SIGINT", () => (stop(), db.close(), process.exit(0)));
  } else {
    console.log(CURSORS);
    db.watch<Row>(CURSORS, [], { key: (r) => r.client, onValue: (rows) => console.log(table(rows).join("\n") + "\n") });
  }
}
