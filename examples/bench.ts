// Chat rooms: one live query per room (the last 50 messages, joined with their authors), and a stream
// of messages each posted to one room. Compares what sqlive runs per commit with re-running every
// query on the table, as table-level invalidation (or polling) would.
//
//   node examples/bench.ts [rooms] [commits]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LiveDatabase } from "../src/index.ts";

const ROOMS = Number(process.argv[2] ?? 1000);
const COMMITS = Number(process.argv[3] ?? 2000);
const PER_ROOM = 50;
const QUERY = `select m.id, m.body, u.name from messages m join users u on u.id = m.user_id where m.room = ? order by m.id desc limit 50`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlive-bench-"));
const file = path.join(dir, "bench.db");
const db = new LiveDatabase(file, { watchFile: false, pollMs: 1_000_000 });
db.exec(`
  create table users(id integer primary key, name text);
  create table messages(id integer primary key, room int not null, user_id int not null, body text, edited int default 0);
  create index messages_room on messages(room, id);
`);
db.transaction(() => {
  for (let u = 1; u <= 100; u++) db.run("insert into users(name) values (?)", `user${u}`);
  for (let i = 0; i < ROOMS * PER_ROOM; i++) db.run("insert into messages(room, user_id, body) values (?, ?, ?)", (i % ROOMS) + 1, (i % 100) + 1, `message ${i}`);
});

const ms = (t: number) => `${(performance.now() - t).toFixed(1)} ms`;
let t = performance.now();
let events = 0;
const lives = Array.from({ length: ROOMS }, (_, r) => db.watch(QUERY, [r + 1], { key: (row) => row.id, onValue: (_rows, evs) => (events += evs.length) }));
console.log(`${ROOMS} live queries started in ${ms(t)}`);

function measure(label: string, write: (i: number) => void) {
  const before = db.stats;
  events = 0;
  const t0 = performance.now();
  for (let i = 0; i < COMMITS; i++) {
    write(i);
    db.sync();
  }
  const per = (performance.now() - t0) / COMMITS;
  const s = db.stats;
  console.log(
    `${label}: ${per.toFixed(3)} ms per commit (write + matching + re-runs + diff), ` +
      `${((s.runs - before.runs) / COMMITS).toFixed(2)} runs, ${((s.rowTests - before.rowTests) / COMMITS).toFixed(1)} row tests, ` +
      `${(events / COMMITS).toFixed(2)} events per commit`,
  );
}

measure("new message in one room   ", (i) => db.run("insert into messages(room, user_id, body) values (?, ?, ?)", (i * 7919) % ROOMS + 1, (i % 100) + 1, `new ${i}`));
measure("edit of a message's text  ", (i) => db.run("update messages set body = ? where id = ?", `edited ${i}`, ((i * 104729) % (ROOMS * PER_ROOM)) + 1));
measure("update of an unread column", (i) => db.run("update messages set edited = edited + 1 where id = ?", ((i * 104729) % (ROOMS * PER_ROOM)) + 1));
measure("user renamed (join side)  ", (i) => db.run("update users set name = ? where id = ?", `renamed ${i}`, (i % 100) + 1));

// What re-running every query on a commit to the table costs: table-level invalidation.
const plain = new DatabaseSync(file);
const stmt = plain.prepare(QUERY);
t = performance.now();
const ROUNDS = 5;
for (let k = 0; k < ROUNDS; k++) for (let r = 1; r <= ROOMS; r++) stmt.all(r);
console.log(`re-running all ${ROOMS} queries (table-level invalidation): ${((performance.now() - t) / ROUNDS).toFixed(1)} ms per commit`);

// The triggers' cost to writers.
const raw = path.join(dir, "raw.db");
const rawDb = new DatabaseSync(raw);
rawDb.exec("pragma journal_mode = wal; create table messages(id integer primary key, room int not null, user_id int not null, body text, edited int default 0); create index messages_room on messages(room, id);");
const N = 20_000;
const insertMany = (conn: DatabaseSync) => {
  const ins = conn.prepare("insert into messages(room, user_id, body) values (?, ?, ?)");
  const t0 = performance.now();
  conn.exec("begin");
  for (let i = 0; i < N; i++) ins.run(i % ROOMS, i % 100, `bulk ${i}`);
  conn.exec("commit");
  return (performance.now() - t0) / N;
};
const without = insertMany(rawDb);
const withTriggers = insertMany(db.writer);
console.log(`insert cost: ${(without * 1000).toFixed(2)} µs without capture, ${(withTriggers * 1000).toFixed(2)} µs with sqlive's triggers`);
t = performance.now();
db.sync();
console.log(`handling that ${N}-row commit: ${ms(t)} (${db.stats.runs} runs so far)`);

for (const l of lives) l.close();
plain.close();
rawDb.close();
db.close();
fs.rmSync(dir, { recursive: true, force: true });
