import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { LiveDatabase, Refused, type RowEvent, type Row } from "../src/index.ts";

function open(t: TestContext, options: ConstructorParameters<typeof LiveDatabase>[1] = { watchFile: false, pollMs: 1_000_000 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlive-"));
  const file = path.join(dir, "test.db");
  const db = new LiveDatabase(file, options);
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  db.exec(`
    create table users(id integer primary key, name text, team int, score int default 0);
    create table messages(id integer primary key, room int not null, user_id int, body text, edited int default 0);
    create index messages_room on messages(room, id);
    insert into users(name, team) values ('ada', 1), ('lin', 1), ('jo', 2);
    insert into messages(room, user_id, body) values (1, 1, 'hi'), (1, 2, 'hey'), (2, 3, 'yo');
  `);
  return { db, file };
}

test("row events for inserts, updates and deletes, keyed", (t) => {
  const { db } = open(t);
  const events: RowEvent<Row>[] = [];
  const live = db.watch("select id, body from messages where room = ? order by id", [1], {
    key: (r) => r.id,
    onValue: (_rows, evs) => events.push(...evs),
  });
  assert.deepEqual(live.data.map((r) => r.body), ["hi", "hey"]);
  db.run("insert into messages(room, user_id, body) values (1, 3, 'new')");
  db.run("update messages set body = 'HI' where id = 1");
  db.run("delete from messages where id = 2");
  db.sync();
  assert.deepEqual(live.data.map((r) => r.body), ["HI", "new"]);
  assert.deepEqual(
    events.map((e) => [e.kind, e.row.id]),
    [
      ["removed", 2],
      ["changed", 1],
      ["added", 4],
    ],
  );
});

test("an update of a column the query does not read does not run it", (t) => {
  const { db } = open(t);
  const live = db.watch("select id, body from messages where room = ? order by id", [1]);
  const before = db.stats;
  db.run("update messages set edited = edited + 1");
  db.sync();
  assert.equal(db.stats.runs, before.runs);
  assert.equal(db.stats.skippedByColumns, before.skippedByColumns + 1);
  assert.equal(live.data.length, 2);
});

test("a commit to other rows does not run the query, through a join too", (t) => {
  const { db } = open(t);
  const single = db.watch("select id, body from messages where room = ? order by id desc limit 50", [1]);
  const joined = db.watch("select m.id, m.body, u.name from messages m join users u on u.id = m.user_id where m.room = ? order by m.id", [1]);
  const before = db.stats;
  db.run("insert into messages(room, user_id, body) values (2, 1, 'elsewhere')");
  db.run("update messages set body = 'yo!' where room = 2");
  db.sync();
  assert.equal(db.stats.runs, before.runs, "neither query ran");
  assert.equal(db.stats.skippedByRows, before.skippedByRows + 2);
  db.run("insert into messages(room, user_id, body) values (1, 1, 'here')");
  db.sync();
  assert.equal(db.stats.runs, before.runs + 2);
  assert.equal(single.data[0]!.body, "here");
  assert.equal(joined.data.at(-1)!.name, "ada");
  // A user renamed is a change to the joined query only, and only if they wrote in room 1.
  db.run("update users set name = 'JO' where id = 3");
  db.sync();
  assert.equal(db.stats.runs, before.runs + 2, "jo wrote only in room 2");
  db.run("update users set name = 'ADA' where id = 1");
  db.sync();
  assert.equal(db.stats.runs, before.runs + 3);
  assert.deepEqual(
    joined.data.map((r) => r.name),
    ["ADA", "lin", "ADA"],
  );
});

test("subscribers to the same query share one run", (t) => {
  const { db } = open(t);
  const a = db.watch("select count(*) as n from messages where room = ?", [1]);
  const b = db.watch("select count(*) as n from messages where room = ?", [1]);
  const before = db.stats.runs;
  db.run("insert into messages(room, body) values (1, 'x')");
  db.sync();
  assert.equal(db.stats.runs, before + 1);
  assert.equal(a.data[0]!.n, 3);
  assert.equal(b.data[0]!.n, 3);
  a.close();
  db.run("insert into messages(room, body) values (1, 'y')");
  db.sync();
  assert.equal(a.data[0]!.n, 3, "a closed subscription keeps its last rows");
  assert.equal(b.data[0]!.n, 4);
});

test("statements no commit can account for are refused with the reason", (t) => {
  const { db } = open(t);
  db.writer.exec("create temp table scratch(x)");
  const cases: [string, RegExp][] = [
    ["select random()", /random\(\)/],
    ["select * from messages where id > abs(random()) % 3", /random/],
    ["select datetime('now')", /current time/],
    ["select * from users where score < strftime('%s')", /current time/],
    ["select * from pragma_table_info('users')", /PRAGMA/],
    ["insert into users(name) values ('x')", /read-only SELECT/],
    ["select * from _sqlive_log", /sqlive's own/],
    ["select 1; select 2", /single SELECT/],
  ];
  for (const [sql, reason] of cases) assert.throws(() => db.watch(sql), (e: unknown) => e instanceof Refused && reason.test(e.reason), sql);
  // The temp table lives on the writer's connection: the engine's own connection does not see it.
  assert.throws(() => db.watch("select * from scratch"), /no such table/);
});

test("explain names what is tracked and why rows cannot be tested alone", (t) => {
  const { db } = open(t);
  assert.deepEqual(db.explain("select id from messages where room = ?", [1]), {
    tables: [{ table: "messages", columns: ["id", "room"], rowTest: true }],
  });
  const agg = db.explain("select room, count(*) from messages group by room");
  assert.match(String(agg.tables[0]!.rowTest), /aggregates/);
  const outer = db.explain("select * from users u left join messages m on m.user_id = u.id");
  assert.match(String(outer.tables[0]!.rowTest), /outer join/);
});

test("a column added to a table reaches queries that read every column", (t) => {
  const { db } = open(t);
  const live = db.watch("select * from users where team = ? order by id", [1]);
  db.exec("alter table users add column email text");
  db.sync();
  assert.ok("email" in live.data[0]!, "the new column is in the rows");
  db.run("update users set email = 'a@x' where id = 1");
  db.sync();
  db.sync(); // the run after the triggers were made again
  assert.equal(live.data[0]!.email, "a@x");
  // The new column is in the capture's column mask: an update of it alone reaches the query.
  db.run("update users set email = 'b@x' where id = 1");
  db.sync();
  assert.equal(live.data[0]!.email, "b@x");
});

test("a dropped table fails the query", (t) => {
  const { db } = open(t);
  let failed: unknown;
  const live = db.watch("select * from users", [], { onError: (e) => (failed = e) });
  db.exec("drop table users");
  db.sync();
  assert.equal(live.status, "error");
  assert.match(String((failed as Error).message), /no such table/);
});

test("async iteration yields events until the subscription closes", async (t) => {
  const { db } = open(t);
  const live = db.watch("select id, body from messages where room = 2 order by id", [], { key: (r) => r.id });
  const seen: string[] = [];
  const done = (async () => {
    for await (const e of live) {
      seen.push(`${e.kind}:${e.row.body}`);
      if (seen.length === 2) live.close();
    }
  })();
  db.run("insert into messages(room, body) values (2, 'a')");
  await new Promise((r) => setTimeout(r, 5));
  db.run("update messages set body = 'b' where body = 'a'");
  await done;
  assert.deepEqual(seen, ["added:a", "changed:b"]);
});

test("writes from another process arrive by the WAL file watch, without sync()", async (t) => {
  // No poll and no heartbeat in the test's time: only the file watch can deliver.
  const { db, file } = open(t, { pollMs: 60_000, heartbeatMs: 60_000 });
  const got = new Promise<RowEvent<Row>>((resolve) => {
    db.watch("select id, body from messages where room = ? order by id", [7], { onAdded: resolve });
  });
  const child = spawnSync(process.execPath, [
    "-e",
    `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(${JSON.stringify(file)}); db.exec("PRAGMA busy_timeout=5000"); db.prepare("insert into messages(room, body) values (7, 'from child')").run();`,
  ]);
  assert.equal(child.status, 0, String(child.stderr));
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("no event within 2s")), 2000).unref());
  const e = (await Promise.race([got, timeout])) as RowEvent<Row>;
  assert.equal(e.row.body, "from child");
});

test("a commit that becomes visible after its WAL write still arrives, without a poll", async (t) => {
  // The WAL file changes when a commit writes its pages; the commit is visible only once they are
  // synced and the WAL index names them. A look on the file event alone can come in between.
  const { db, file } = open(t, { pollMs: 60_000, heartbeatMs: 60_000 });
  let seen = 0;
  let wake: (() => void) | undefined;
  db.watch("select count(*) as n from messages where room = 9", [], {
    onValue: () => {
      seen++;
      wake?.();
    },
  });
  const script = (n: number) =>
    `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(${JSON.stringify(file)});` +
    `db.exec("PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL");` +
    `db.exec("BEGIN IMMEDIATE; UPDATE messages SET edited = edited + 1; INSERT INTO messages(room, body) VALUES (9, 'm${n}'); UPDATE users SET score = score + 1; COMMIT");`;
  for (let round = 1; round <= 5; round++) {
    const arrived = new Promise<void>((resolve) => (wake = resolve));
    const child = spawnSync(process.execPath, ["-e", script(round)]);
    assert.equal(child.status, 0, String(child.stderr));
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error(`round ${round}: no event within 1s`)), 1000).unref());
    await Promise.race([arrived, timeout]);
    assert.equal(seen, round);
  }
});

test("a watcher dropped by another (and its log pruned) runs everything again", (t) => {
  const { db, file } = open(t);
  const live = db.watch("select id, body from messages where room = ? order by id", [1]);
  const other = new DatabaseSync(file);
  t.after(() => other.close());
  // Another watcher took this one for dead: its place is gone, and the log with it.
  other.exec("insert into _sqlive_watchers values ('someone else', 0, 9e15)");
  other.exec("delete from _sqlive_watchers where id != 'someone else'");
  other.exec("insert into messages(room, body) values (1, 'lost?')");
  other.exec("delete from _sqlive_log");
  db.sync();
  assert.deepEqual(live.data.map((r) => r.body), ["hi", "hey", "lost?"]);
});

test("uninstall removes every trigger and table", (t) => {
  const { db } = open(t);
  const live = db.watch("select * from users");
  live.close();
  db.uninstall();
  const left = db.all("select name from sqlite_schema where name like '%sqlive%'");
  assert.deepEqual(left, []);
});
