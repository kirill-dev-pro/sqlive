// A differential test: random writes of every kind against live queries of every shape. After each
// batch, each live query's rows must equal a fresh run of its statement, and the events it emitted,
// applied in order to its previous rows, must give the new rows.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LiveDatabase, type LiveQuery, type Params, type Row } from "../src/index.ts";

function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

const SCHEMA = `
create table users(id integer primary key, name text collate nocase, team int, active int default 1, score real);
create unique index users_name on users(name);
create table messages(id integer primary key, room int not null, user_id int, body text, pinned int default 0, edited int default 0);
create index messages_room on messages(room, id);
create table tags(msg int, tag text, primary key (msg, tag)) without rowid;
create table plain(a, b);
create view room1 as select * from messages where room = 1;
create view pinned2 as select id, body from messages where room = 2 and pinned = 1;
`;

type Q = { sql: string; params: Params; ordered: boolean; key?: (r: Row) => unknown };
const byId = (r: Row) => r.id;

const QUERIES: Q[] = [
  ...[1, 2, 3].map((room) => ({ sql: "select id, body, user_id from messages where room = ? order by id desc limit 3", params: [room], ordered: true, key: byId })),
  ...[1, 2].map((room) => ({ sql: "select * from messages where room = ? and pinned = 1 order by id", params: [room], ordered: true, key: byId })),
  { sql: "select id, body from messages where body like 'h%' order by id", params: [], ordered: true },
  { sql: "select distinct room from messages order by room", params: [], ordered: true },
  ...[1, 3].map((room) => ({ sql: "select count(*) as n from messages where room = ?", params: [room], ordered: true })),
  { sql: "select room, count(*) as n, max(id) as m from messages group by room order by room", params: [], ordered: true },
  ...[1, 2].map((room) => ({
    sql: "select m.id, m.body, u.name from messages m join users u on u.id = m.user_id where m.room = ? order by m.id",
    params: [room],
    ordered: true,
    key: byId,
  })),
  { sql: "select u.name, m.id from users u left join messages m on m.user_id = u.id and m.room = 1 order by u.id, m.id", params: [], ordered: true },
  { sql: "select * from users where id in (select user_id from messages where room = ?) order by id", params: [2], ordered: true },
  { sql: "select * from users u where not exists (select 1 from messages m where m.user_id = u.id) order by id", params: [], ordered: true },
  { sql: "select * from room1 order by id", params: [], ordered: true },
  { sql: "select id from pinned2 order by id", params: [], ordered: true },
  { sql: "select * from tags where tag = ? order by msg", params: ["x"], ordered: true },
  { sql: "select rowid, a from plain where b > 2 order by rowid", params: [], ordered: true },
  { sql: "select id from users where name = 'ADA' order by id", params: [], ordered: true },
  ...[1, 2].map((team) => ({ sql: "select name from users where team = ? order by name, id", params: [team], ordered: true })),
  { sql: "select a.id as x, b.id as y from users a join users b on a.team = b.team and a.id < b.id order by 1, 2", params: [], ordered: true },
  { sql: "select id from messages order by id limit 2 offset 1", params: [], ordered: true },
  ...[1, 2].map((room) => ({ sql: "select body from messages where room = ?", params: [room], ordered: false })),
  { sql: "with r as (select * from messages where room = ?) select count(*) as n from r", params: [2], ordered: true },
  { sql: "select id from users where team = 1 union select user_id from messages where room = 2 order by 1", params: [], ordered: true },
  { sql: "select u.id, u.name, m.body from users u join messages m on m.user_id = u.id where u.team = ? and m.pinned = 0 order by m.id", params: [1], ordered: true },
  { sql: "select id, body from messages where id = ?", params: [5], ordered: true },
  // Groups of subscriptions to one statement, whose rows are tested in one run (or not, for LIMIT ?).
  ...[{ room: 1 }, { ":room": 2 }, { room: 3 }].map((p) => ({ sql: "select id, body from messages where room = :room and pinned = 0 order by id", params: p, ordered: true })),
  ...[["1"], [2], [3]].map((p) => ({ sql: "select id from messages where room = ? order by id", params: p, ordered: true })),
  ...[[1, 2], [2, 2]].map((p) => ({ sql: "select id from messages where room = ? order by id desc limit ?", params: p, ordered: true })),
  ...[[1], [2]].map((p) => ({ sql: "select id from messages where body != 'what?' and room = ?1 and ?1 = room order by id", params: p, ordered: true })),
  ...[[1], [2]].map((p) => ({ sql: "select id from messages where (? || '') = '1.0' and room = 1 order by id", params: p, ordered: true })),
  ...[["!", 1], ["?", 2]].map((p) => ({ sql: "select id, body || ? as tagged from messages where room = ? order by id", params: p, ordered: true })),
];

const NAMES = ["ada", "Ada", "ADA", "lin", "jo", "kim", "max", "eve"];
const BODIES = ["hello", "hi", "yo", "hey there", "ok", "Hello"];

test("live results equal fresh runs under random writes", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlive-fuzz-"));
  const file = path.join(dir, "fuzz.db");
  const db = new LiveDatabase(file, { watchFile: false, pollMs: 1_000_000 });
  const other = new DatabaseSync(file); // a writer sqlive does not know of
  t.after(() => {
    other.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  other.exec("PRAGMA busy_timeout = 5000");
  db.exec(SCHEMA);
  const seedNames = ["ada", "lin", "jo", "kim", "max", "eve"];
  for (let i = 1; i <= 6; i++) db.run("insert into users(name, team, score) values (?, ?, ?)", seedNames[i - 1]!, (i % 3) + 1, i);
  for (let i = 1; i <= 12; i++) db.run("insert into messages(room, user_id, body) values (?, ?, ?)", (i % 3) + 1, (i % 6) + 1, BODIES[i % BODIES.length]!);

  const r = rng(Number(process.env.FUZZ_SEED ?? 12345));
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  const lives: { q: Q; live: LiveQuery; mirror: Row[]; batches: number }[] = [];
  for (const q of QUERIES) {
    const entry = { q, live: undefined as unknown as LiveQuery, mirror: [] as Row[], batches: 0 };
    entry.live = db.watch(q.sql, q.params, {
      ...(q.key ? { key: q.key } : {}),
      onRemoved: (e) => void entry.mirror.splice(e.oldIndex, 1),
      onAdded: (e) => void entry.mirror.splice(e.newIndex, 0, e.row),
      onChanged: (e) => {
        entry.mirror.splice(e.oldIndex, 1);
        entry.mirror.splice(e.newIndex, 0, e.row);
      },
      onValue: (rows) => {
        entry.batches++;
        assert.deepEqual(entry.mirror, rows, `events rebuild the rows of: ${q.sql}`);
      },
    });
    entry.mirror = [...entry.live.data];
    lives.push(entry);
  }

  const writes: ((w: (sql: string, ...p: any[]) => void) => void)[] = [
    (w) => w("insert into messages(room, user_id, body) values (?, ?, ?)", pick([1, 2, 3]), pick([1, 2, 3, 4, 5, 6, 7]), pick(BODIES)),
    (w) => w("update messages set body = ? where id = (select id from messages order by random() limit 1)", pick(BODIES)),
    (w) => w("update messages set edited = edited + 1 where room = ?", pick([1, 2, 3])),
    (w) => w("update messages set pinned = 1 - pinned where id % 3 = ?", pick([0, 1, 2])),
    (w) => w("update messages set room = ? where id = (select id from messages order by random() limit 1)", pick([1, 2, 3])),
    (w) => w("delete from messages where id = (select id from messages order by random() limit 1)"),
    (w) => w("update messages set id = (select max(id) from messages) + 1 where id = (select min(id) from messages)"),
    (w) => w("insert or replace into users(name, team, score) values (?, ?, ?)", pick(NAMES), pick([1, 2, 3]), r()),
    (w) => w("insert into users(id, name, team) values (?, ?, ?) on conflict(id) do update set team = excluded.team", pick([1, 2, 3, 9]), `u${Math.floor(r() * 1000)}`, pick([1, 2])),
    (w) => w("update users set score = score + 1 where team = ?", pick([1, 2, 3])),
    (w) => w("update users set team = ? where id = ?", pick([1, 2, 3]), pick([1, 2, 3, 4, 5, 6])),
    (w) => w("update users set name = ? where id = ?", pick(NAMES), pick([1, 2, 3, 4, 5, 6])), // may hit the unique index: fails
    (w) => w("update or replace users set name = ? where id = ?", pick(NAMES), pick([1, 2, 3, 4, 5, 6])),
    (w) => w("update users set name = upper(name) where id = ?", pick([1, 2, 3])),
    (w) => w("delete from users where id = ?", pick([1, 2, 3, 4, 5, 6, 7, 8])),
    (w) => w("insert or ignore into tags(msg, tag) values (?, ?)", pick([1, 2, 3, 4]), pick(["x", "y"])),
    (w) => w("delete from tags where msg = ?", pick([1, 2, 3, 4])),
    (w) => w("update tags set tag = case tag when 'x' then 'y' else 'x' end where msg = ?", pick([1, 2, 3, 4])),
    (w) => w("insert into plain values (?, ?)", pick(["p", "q"]), pick([1, 2, 3, 4])),
    (w) => w("update plain set b = ? where rowid = (select rowid from plain order by random() limit 1)", pick([1, 2, 3, 4])),
    (w) => w("delete from plain where rowid = (select rowid from plain order by random() limit 1)"),
    (w) => w("update plain set rowid = (select max(rowid) from plain) + 1 where rowid = (select min(rowid) from plain)"),
    (w) => w("insert or replace into messages(id, room, user_id, body) values (?, ?, ?, ?)", pick([1, 2, 3, 4, 5]), pick([1, 2, 3]), pick([1, 2, 3]), pick(BODIES)),
  ];

  for (let step = 0; step < Number(process.env.FUZZ_STEPS ?? 400); step++) {
    const viaOther = r() < 0.25;
    const w = (sql: string, ...p: any[]) => {
      try {
        if (viaOther) other.prepare(sql).run(...p);
        else db.run(sql, ...p);
      } catch (e) {
        if (!/constraint/i.test((e as Error).message)) throw e;
      }
    };
    const n = 1 + Math.floor(r() * 3);
    if (r() < 0.3) {
      // Several writes to several tables in one commit.
      const conn = viaOther ? other : db.writer;
      conn.exec("BEGIN IMMEDIATE");
      for (let i = 0; i < n + 1; i++) pick(writes)(w);
      conn.exec("COMMIT");
    } else for (let i = 0; i < n; i++) pick(writes)(w);
    db.sync();
    for (const { q, live } of lives) {
      const stmt = db.writer.prepare(q.sql);
      const fresh = Array.isArray(q.params) ? stmt.all(...(q.params as any[])) : stmt.all(q.params as any);
      if (q.ordered) assert.deepEqual(live.data, fresh, `step ${step}: ${q.sql} ${JSON.stringify(q.params)}`);
      else assert.deepEqual([...live.data].map((x) => JSON.stringify(x)).sort(), fresh.map((x) => JSON.stringify(x)).sort(), `step ${step}: ${q.sql}`);
    }
  }
  const s = db.stats;
  console.log("fuzz stats", s, "batches", lives.reduce((a, l) => a + l.batches, 0));
  assert.ok(s.skippedByRows > 0, "some queries were skipped by testing rows");
  assert.ok(s.skippedByColumns > 0, "some queries were skipped by columns");
  for (const { live } of lives) live.close();
});
