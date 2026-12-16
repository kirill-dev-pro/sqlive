// Tails what visitors do on the canvas, from another process: the live query the server's terminal
// pane shows, run here against the same file.
//
//   node examples/draw/tail.ts [path/to/draw.db]

import { LiveDatabase } from "../../src/index.ts";

interface Event {
  id: number;
  type: string;
  data: string; // JSON
}

const db = new LiveDatabase(process.argv[2] ?? new URL("./draw.db", import.meta.url).pathname);

const events = db.watch<Event>("select id, type, data from events order by id", [], { key: (e) => e.id });

console.log("Streaming events from draw.db...");
for await (const e of events) { // live change stream!
  if (e.kind === "added") console.log(e.row.type, JSON.parse(e.row.data));
}
