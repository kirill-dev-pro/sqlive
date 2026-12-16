// The top two players by total score, live. Run it, then write from another terminal:
//
//   node examples/leaderboard.ts
//   sqlite3 leaderboard.db "insert into scores values ('Jo', 25), ('Ada', 5)"
//
// The sqlite3 shell knows nothing of sqlive: its commit runs the capture triggers stored in the
// file, and this process hears of it through the WAL file.

import { LiveDatabase } from "../src/index.ts";

const db = new LiveDatabase(process.argv[2] ?? "leaderboard.db");
db.exec("create table if not exists scores(player text not null, points int not null)");
if ((db.get<{ n: number }>("select count(*) as n from scores")?.n ?? 0) === 0) {
  db.exec("insert into scores values ('Ada', 90), ('Lin', 80), ('Jo', 75)");
}

type Score = { player: string; total: number };
const live = db.watch<Score>(
  `select player, sum(points) as total
   from scores
   group by player
   order by total desc, player
   limit 2`,
  [],
  { key: (row) => row.player },
);
console.table(live.data);

for await (const event of live) {
  const row = event.row;
  if (event.kind === "added") console.log("added", row.player, row.total);
  if (event.kind === "removed") console.log("removed", row.player, row.total);
  if (event.kind === "changed") console.log("changed", row.player, event.previous.total, "→", row.total);
}
