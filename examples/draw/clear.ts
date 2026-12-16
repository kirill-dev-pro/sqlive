// Clears the board on every page. A plain node:sqlite connection, which knows nothing of sqlive: the
// capture triggers in the file log the deletes, the server's live query on `strokes` sees every row go,
// and every page gets `canvas_cleared`. The bots clear the board the same way between their pictures.
//
//   node examples/draw/clear.ts [path/to/draw.db]

import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync(process.argv[2] ?? new URL("./draw.db", import.meta.url).pathname);
db.exec("PRAGMA busy_timeout = 5000");
db.exec(`BEGIN IMMEDIATE;
  DELETE FROM strokes;
  UPDATE cursors SET stroke = NULL WHERE stroke IS NOT NULL;
  INSERT INTO events (type, data, client, at) VALUES ('canvas_cleared', '{"by":"clear.ts"}', NULL, unixepoch('subsec') * 1000);
COMMIT`);
console.log("Cleared.");
db.close();
