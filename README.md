# sqlive

Live queries for SQLite, in the spirit of [Kyber](https://github.com/reylosql/kyber): any `SELECT` becomes a subscription. After every commit that can change its result the query runs again, and the subscriber gets the rows that were `added`, `changed` or `removed`, whoever made the commit, even the `sqlite3` shell.

Site, live demo and docs: **https://sqlive.kcrz.dev** · [Русский](README.ru.md)

Status: prototype. TypeScript with no dependencies, on the built-in SQLite of Node 26+ (`node:sqlite`) or Bun 1.4+.

```sh
npm install @kcrz/sqlive     # or: bun add @kcrz/sqlive
```

```ts
import { LiveDatabase } from "@kcrz/sqlive";

const db = new LiveDatabase("app.db");
const top = db.watch(
  `select player, sum(points) as total from scores
   group by player order by total desc, player limit 2`,
  [],
  { key: (row) => row.player },
);

console.log(top.data); // the rows now

for await (const e of top) {
  if (e.kind === "changed") console.log(e.row.player, e.previous.total, "→", e.row.total);
}
```

Writes can come from anywhere: `db.run()`, any other connection or process, even `sqlite3` in another terminal:

```console
$ node examples/leaderboard.ts            # terminal 1
$ sqlite3 leaderboard.db "insert into scores values ('Jo', 25), ('Ada', 5)"   # terminal 2

removed Lin 80
added Jo 100
changed Ada 90 → 95
```

The whole API, with examples and use cases: [sqlive.kcrz.dev/docs](https://sqlive.kcrz.dev/docs).

## Demo: a shared board

The same demo as [kybersql.com/#demo](https://kybersql.com/#demo): everyone draws on one board, next to a terminal with a live query on the log of what people did. Everything the pages show comes out of SQLite through live queries, and the board is the same for everyone: it is the rows of the `strokes` table. Bots draw on it on a schedule, then it is cleared. It runs on the first screen of [sqlive.kcrz.dev](https://sqlive.kcrz.dev); more in [examples/draw](examples/draw/README.md).

```sh
bun dev         # http://127.0.0.1:5180, with a live table of cursors in the terminal
npm run draw    # the same on Node
```

## How it works

| Task | Kyber (Postgres) | sqlive (SQLite) |
|---|---|---|
| Learn which rows a commit changed | a background worker decodes the WAL (logical decoding) | `AFTER INSERT/UPDATE/DELETE` triggers write the rowid, a mask of changed columns and the old row to `_sqlive_log`. The triggers live in the database file, so they fire for every writer |
| Learn that a commit happened | the WAL decoder inside the server | `fs.watch` on the `-wal` file (under 1 ms) plus `PRAGMA data_version`. A commit writes its pages to the WAL before it becomes visible (the `-shm` index is updated after `fsync`, with no event), so after a WAL write `data_version` is checked every millisecond for 12 ms, then at 30 and 150 ms. A fallback poll runs every second. Under Bun `fs.watch` says nothing of writes to a WAL another connection holds open, so there `data_version` is checked every 5 ms (about 0.8% of a core when idle) |
| Learn what a query reads | a hook in the executor: the index ranges actually scanned | the authorizer while the query compiles: tables and columns (through views, CTEs and subqueries) |
| Decide what to re-run | an index of keys and ranges | three levels, below |
| Re-run | in a batch in one `REPEATABLE READ` snapshot | in a batch in one read transaction on a connection of its own (WAL: the writer is never blocked) |
| Deliver the changes | positional edits plus a client-side diff | a diff by row hashes, Firestore-shaped events (each index counts the events before it in the batch), a moved row is one event (LIS) |
| Shared subscriptions | one run for the same SQL and parameters | the same |

### Three levels of matching a commit to a query

No level can miss a change. Each only sets aside queries that certainly did not change.

1. **Tables.** A commit touches only the queries that read its tables.
2. **Columns.** An `UPDATE` touches a query only if it changed a column the query reads, or the rowid. The comparison is strict (`COLLATE BINARY` plus `typeof`), so `'ada' → 'ADA'` in a `NOCASE` column and `1 → 1.0` count as changes too.
3. **Rows.** The counterpart of what Kyber does with index ranges. For "monotonic" queries (inner joins of tables that each appear once; filters, `DISTINCT`, `ORDER BY`, `LIMIT`; no aggregates, windows, subqueries, outer joins or `OFFSET`) the result depends only on the set of rows that pass the filters and joins. If a commit changed one of the query's tables, sqlive runs **the query itself** on a temporary copy of that table holding only the changed rows: their versions before the commits, then the current ones. The copy stands in through a CTE named like the table; it is made from the original `CREATE TABLE`, so types, affinity and collations match, and its indexes are copied. If no version produced anything, the result could not have changed. Subscriptions to the same SQL with different parameters (1,000 chat rooms) are checked with **one** query: the parameters become rows of a CTE and the query runs as a correlated subquery.

The shape of a query is read from `EXPLAIN QUERY PLAN` and the bytecode (`AggStep`, `OffsetLimit`, `NullRow`). Anything unrecognized counts as non-monotonic: that costs an extra run, never a missed change.

`db.explain(sql, params)` shows what is tracked and why rows can't be tested one by one:

```ts
db.explain("select room, count(*) from messages group by room")
// { tables: [{ table: "messages", columns: ["room"], rowTest: "it aggregates or has a window function" }] }
```

### Refusals, with the reason

Like Kyber, sqlive refuses what a commit cannot account for, and says why (`Refused.reason`): `random()`, the clock (`'now'`, `strftime('%s')`, `current_timestamp`), temporary tables, `pragma_*`, virtual tables (FTS), attached databases, anything other than one read-only `SELECT`.

### Several processes

Each watcher registers in `_sqlive_watchers` and every 2 s records how far it has read the log. The log is pruned up to the slowest watcher. A watcher silent for more than 60 s is dropped; if it was dropped and the log pruned meanwhile, it notices and re-runs all its queries. This is tested.

## Checking it is right

- **A randomized differential test** (`test/fuzz.test.ts`): 44 live queries of every shape (aggregates, joins, left joins, `NOT EXISTS`, `IN (subquery)`, views, self-joins, `OFFSET`, `WITHOUT ROWID`, `NOCASE`, named parameters, `LIMIT ?`) under random writes of every kind (`INSERT OR REPLACE`, `UPDATE OR REPLACE`, upserts, rowid changes, transactions over several tables, writes from another connection). After every step each live result is compared with a fresh run, and the events applied in order must give the new result. 10 seeds × 1,500 steps, no difference.
- **Mutation testing of the test itself**: 13 deliberate bugs (row tests off, REPLACE ignored, a mask without `BINARY`, views not checked, a parameter's type lost…); the test catches all 13.
- `test/live.test.ts`: skips by column and by row, shared subscriptions, refusals, `ALTER TABLE`, a dropped table, async iteration, a write from another process through the WAL without `sync()`, a commit that becomes visible after its WAL write (without the fix this test fails 3 times out of 3).

```sh
npm test        # or: bun test
```

## Numbers

`node examples/bench.ts`: 1,000 rooms, one subscription per room (messages joined with their authors, the last 50), 50,000 messages. Time per commit (macOS, Node 26):

| Commit | sqlive | runs | re-running all 1,000 queries |
|---|---|---|---|
| a new message in one room | **0.65 ms** | 1 | 23 ms |
| an edited message | **1.1 ms** | 1 | 23 ms |
| an `UPDATE` of a column nobody reads | **0.09 ms** | 0 | 23 ms |
| a renamed author (the join side, really changes ~20 rooms) | 15 ms | 20 | 23 ms + diff |

What the writer pays: inserting a row takes 0.57 µs without the triggers and 2.1 µs with them.

### Against Kyber and SpacetimeDB on one machine

Kyber's own benchmark (`kybersql/bench/rooms/race.mjs`): the top 10 of a league of 1,000 players. The writer moves players to first place and drops them out of the table, and every top 10 the reader gets is checked in full. The workload, the check and the timing are Kyber's; only the backend is sqlive's, [`examples/kyber-race.mjs`](examples/kyber-race.mjs). For SpacetimeDB there is a module and a client.

- **Machine and systems.** Apple M5 Pro. Kyber built from source for Postgres 18.6 (Homebrew), with preload and `wal_level=logical`. SpacetimeDB 2.18.0 run locally (`spacetime start`).
- **Clients.** All on Node 26.13 except where Bun is named. Writer and reader are separate connections.
- **Runs.** 3 rounds, the order of the systems rotated each round. Each run: 100 isolated writes and 4 seconds at each write rate.

On macOS the result depends heavily on how durable a commit is. A plain `fsync` does not flush the SSD cache and costs 35–50 µs; a real flush (`F_FULLFSYNC`) costs about 4.5 ms (`pg_test_fsync` on this machine). The defaults differ: Kyber and sqlive on Node `fsync` without a flush, SQLite under Bun is built with `synchronous=NORMAL` for WAL and does not sync on commit at all, SpacetimeDB (confirmed reads) waits for a real flush. So the comparison is made at equal settings, three levels of them; each sqlive run reads its settings back from SQLite and records them.

Median from sending a write to a checked top 10 on the reader:

| | Commit synced to the OS (`fsync`) | Flushed through the drive cache (`F_FULLFSYNC`) | No wait for the disk |
|---|---:|---:|---:|
| Kyber | 0.69 ms | 4.41 ms | 0.70 ms |
| SpacetimeDB, view `top(7)` | — | 4.68 ms | 0.72 ms |
| sqlive, writes through the same `LiveDatabase` (Node) | **0.49 ms** | | |
| sqlive, writes through the same `LiveDatabase` (Bun) | **0.47 ms** | | |
| sqlive, another connection on the same thread (Node) | 0.53 ms | | **0.48 ms** |
| sqlive, writer in another thread (Node) | 1.73 ms | 5.07 ms | 0.51 ms |

Under load, checked boards per second reaching the reader:

| | `fsync`, 960 writes/s | `fsync`, 1,920 writes/s | `F_FULLFSYNC`, 960 writes/s | no wait, 1,920 writes/s |
|---|---:|---:|---:|---:|
| Kyber | 960 | 1,919 | 249 | 1,907 |
| SpacetimeDB | — | — | 244 | 1,006 |
| sqlive, writer in another thread | 932 | 1,806 | 202 | 1,885 |

- **The app writes itself** (as the demo does): sqlive is 1.4× faster than Kyber at the same durability. That comes from being embedded: no TCP to a separate Postgres process.
- **Another thread or process writes**: Kyber is 2.5× faster. sqlive hears of the commit through the WAL write, but the commit becomes visible later (the `-shm` index is updated after `fsync`, and writes to the memory-mapped `-shm` raise no event), so sqlive checks `data_version` every millisecond, which adds about 1.4 ms.
- **A full flush of the drive cache**: all three are bound by the disk, about 4.5 ms per commit. Postgres and SpacetimeDB group commits under load and deliver about 245 boards a second; SQLite can't, sqlive delivers about 200.
- **No wait for the disk**: sqlive is about 1.4× faster than Kyber and SpacetimeDB. SpacetimeDB does not pass more than ~1,000 writes a second from one client.
- **Kyber's published numbers** (1.30 ms) were taken on a 4-core Xeon VM and do not carry over.

The SpacetimeDB module reads the top 10 with a full pass over the league and a sort. The natural plan, the first 10 rows of the index `(league, rank, id)`, as Kyber does for Convex, is kept wrong by SpacetimeDB 2.18 after updates: a player who drops out of the top stays in the view with the new score, and the one who took the place does not appear. The same index scan inside a reducer returns the right rows. Kyber's benchmark rejects such boards.

## Limits, and what's next

- **Matching is linear in the number of distinct SQL texts on a table.** Subscriptions to the same SQL are checked with one query, but there is no real "key → queries" index like Kyber's yet. Next step: read from the bytecode that, say, `room = ?1` is an index lookup and keep a `Map(room → subscriptions)`.
- Aggregates, outer joins and subqueries re-run in full when a commit touched the columns they read. There is no incremental recompute of groups like Kyber's delta path.
- The `_sqlive_*` triggers and tables live in the database schema (`db.uninstall()` removes them). Changes that bypass the triggers are not seen: a file replaced by a backup, or a connection with triggers off (`SQLITE_DBCONFIG_ENABLE_TRIGGER`).
- `WITHOUT ROWID` tables are tracked by table and column, without row tests.
- Telling "the current time" apart is heuristic (by the query text and parameters).
- There is no row-level security, because SQLite has none. Access control stays in the application.
- Subscribers live in one process (Node or Bun).
- Under Bun, SQLite by default does not sync the WAL on each commit (`synchronous=NORMAL`); under Node it does (`FULL`). For the same durability run `db.exec("PRAGMA synchronous = FULL")`.
- A commit from another thread or process is noticed about 1–1.5 ms later than one made through the same `LiveDatabase` (see above). There is no network protocol for browsers yet (like `kyber.next()`).
- Tested on macOS. On Linux `fs.watch` uses inotify and should behave the same, but that has not been tested (the demo at sqlive.kcrz.dev runs on Linux under Bun, which polls instead).

## License

MIT
