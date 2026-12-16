// Kyber's own leaderboard benchmark (kybersql/bench/rooms/race.mjs) with sqlive as the backend: the same
// 1,000 players, the same writes, the same full check of every top 10 delivered, and the same timing
// harness (refresh.mjs), all imported from a Kyber checkout. Only the backend below is sqlive's.
//
//   (cd path/to/kyber/kybersql && npm install)     its harness imports the Kyber driver
//   KYBER=path/to/kyber node examples/kyber-race.mjs [count] [seconds] [rates] [separate|same]
//   KYBER=path/to/kyber bun  examples/kyber-race.mjs ...
//
// worker: the writer is another thread with its own SQLite connection, as a client of a server is, so
// sqlive hears of each commit only through the file, and the writes never hold up the reader's thread.
// separate: another connection on the reader's own thread (its synchronous writes block that thread).
// same: the writes go through the LiveDatabase.
// SQLIVE_SYNC=FULL|NORMAL|OFF and SQLIVE_FULLFSYNC=1 set how durable each commit is (see below).
// Then run Kyber's side on the same machine: KYBER_BENCH_PG=... node race.mjs kyber [count] [seconds] [rates].

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { loadavg } from "node:os";
import { LiveDatabase } from "../src/index.ts";

if (!process.env.KYBER) throw new Error("Set KYBER to a checkout of https://github.com/reylosql/kyber");
const rooms = path.resolve(process.env.KYBER, "kybersql/bench/rooms");
const { initialScores, writeForVersion, verifyBoard } = await import(path.join(rooms, "race.mjs"));
const { measureTicks } = await import(path.join(rooms, "refresh.mjs"));

const [n = "100", length = "4", order = "60,120,240,480,960,1920", writerKind = "worker"] = process.argv.slice(2);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlive-race-"));
const file = path.join(dir, "race.db");
const league = 7;
const query = "select id, score from scores where league = ? order by score desc, id limit 10";

const live = new LiveDatabase(file);
const writer = writerKind === "same" ? null : new DatabaseSync(file);
writer?.exec("pragma busy_timeout = 5000");
const setup = writer ?? live;
// How durable a commit is, the same whatever the runtime: SQLite under Bun defaults to synchronous=NORMAL
// in WAL mode (no sync at commit), under Node to FULL. SQLIVE_SYNC=FULL|NORMAL|OFF sets it; SQLIVE_FULLFSYNC=1
// makes each sync a full flush of the drive's cache on macOS (F_FULLFSYNC), as Postgres's fsync_writethrough.
if (process.env.SQLIVE_SYNC) setup.exec(`pragma synchronous = ${process.env.SQLIVE_SYNC}`);
if (process.env.SQLIVE_FULLFSYNC === "1") setup.exec("pragma fullfsync = 1");
const pragma = (name) => (writer ? writer.prepare(`pragma ${name}`).get() : live.get(`pragma ${name}`))[name];
const durability = { synchronous: pragma("synchronous"), fullfsync: pragma("fullfsync") };
setup.exec("create table scores(id int primary key, league int not null, score int not null)");
setup.exec("create index scores_board on scores(league, score desc, id)");
setup.exec("begin");
for (const { id, score } of initialScores()) {
  if (writer) writer.prepare("insert into scores values (?, ?, ?)").run(id, league, score);
  else live.run("insert into scores values (?, ?, ?)", id, league, score);
}
setup.exec("commit");
setup.exec("analyze");

let worker;
const replies = new Map();
if (writerKind === "worker") {
  worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(workerData.file);
    db.exec("pragma busy_timeout = 5000");
    if (workerData.sync) db.exec("pragma synchronous = " + workerData.sync);
    if (workerData.full) db.exec("pragma fullfsync = 1");
    const read = (n) => db.prepare("pragma " + n).get()[n];
    parentPort.postMessage({ synchronous: read("synchronous"), fullfsync: read("fullfsync") });
    let update;
    parentPort.on("message", ([n, id, score]) => {
      update ??= db.prepare("update scores set score = ? where id = ?");
      update.run(score, id);
      parentPort.postMessage(n);
    });`,
    { eval: true, workerData: { file, sync: process.env.SQLIVE_SYNC, full: process.env.SQLIVE_FULLFSYNC === "1" } },
  );
  Object.assign(durability, await new Promise((resolve) => worker.once("message", resolve)));
  worker.on("message", (v) => {
    replies.get(v)?.();
    replies.delete(v);
  });
}

let update;
let result;
try {
  result = await measureTicks(
    {
      listen(emit, fail) {
        const check = (rows) => {
          const v = verifyBoard(rows);
          if (v === null) return fail(new Error("Invalid top ten: " + JSON.stringify(rows.slice(0, 3))));
          emit(v);
        };
        const q = live.watch(query, [league], { key: (r) => r.id, onValue: (rows) => check(rows) });
        check(q.data);
        update = writer?.prepare("update scores set score = ? where id = ?");
      },
      write(v) {
        const { id, score } = writeForVersion(v);
        if (worker) return new Promise((resolve) => (replies.set(v, resolve), worker.postMessage([v, id, score])));
        if (update) update.run(score, id);
        else live.run("update scores set score = ? where id = ?", score, id);
        return Promise.resolve();
      },
    },
    { count: Number(n), seconds: Number(length), rates: order.split(",").map(Number), includeSerial: process.env.BENCH_NO_SERIAL !== "1" },
  );
} finally {
  await worker?.terminate();
  live.close();
  writer?.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
const runtime = typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`;
process.stdout.write(
  JSON.stringify({ mode: `sqlive-${writerKind}`, players: initialScores().length, workload: "mixed-rise-demote", durability, runtime, measuredAt: new Date().toISOString(), hostLoad: loadavg(), ...result }) + "\n",
  () => process.exit(0),
);
