# sqlive

Live queries for SQLite. Watch any `SELECT` and get the rows that change, whoever writes to the database: your app, another process, a cron job, even the `sqlite3` shell.

TypeScript with no dependencies, on the SQLite built into Node 26+ and Bun 1.4+. Site, live demo and docs: **[sqlive.kcrz.dev](https://sqlive.kcrz.dev)**.

## Hello, world

```sh
npm install @kcrz/sqlive     # or: bun add @kcrz/sqlive
```

```ts
// hello.ts
import { LiveDatabase } from "@kcrz/sqlive";

const db = new LiveDatabase("hello.db");
db.exec("create table if not exists greetings (id integer primary key, text text)");

db.watch("select id, text from greetings order by id", [], {
  key: (row) => row.id,
  onAdded: ({ row }) => console.log("new greeting:", row.text),
});

db.run("insert into greetings (text) values (?)", "hello, world");
```

```console
$ node hello.ts                # or: bun hello.ts
new greeting: hello, world
```

It keeps watching. Write to the same file from another terminal, with nothing of sqlive in it:

```console
$ sqlite3 hello.db "insert into greetings (text) values ('hi from the shell')"
```

and the first terminal prints `new greeting: hi from the shell`.

## What you get

- **The rows now, then what changed.** `watch()` returns the query's rows in `data`, then row events: `added`, `changed` (with the previous row) and `removed`, with positions. Take them as callbacks or with `for await`.
- **Any writer.** sqlive keeps its capture triggers in the database file, so every connection and process records what it changed, and sqlive hears each commit through the WAL file.
- **Only what can change runs again.** A commit wakes only the queries that read its tables, then only those that read the columns it changed, then, for filters, joins and `LIMIT`, only those whose rows it could touch. Subscriptions to the same SQL and parameters share one run.
- **Refusals that explain.** A query no commit can account for (`random()`, `'now'`, temporary or virtual tables) is refused with the reason.

```ts
const top = db.watch("select player, score from scores order by score desc limit 10", [], {
  key: (row) => row.player,
});
console.log(top.data); // the rows now
for await (const e of top) console.log(e.kind, e.row); // then every change
```

## Where it runs

sqlive needs **a SQLite file on a local disk and a long-running Node or Bun process** next to it: a server, a worker, a CLI. Any number of processes on that machine can watch and write the same file.

- **Dev and prod alike**, as long as prod also has a local disk: a VPS, or a container with a volume. Only the path changes. Without a volume the file goes with each redeploy.
- **Backups to S3** with [Litestream](https://litestream.io), running next to your app: it streams the file's WAL to S3 and restores it on a new machine. Tested with Litestream replicating to a local directory: sqlive got every commit while it ran, and worked straight away on the restored copy. Replicating to S3 changes only where the copy goes.
- **Not supported:** a remote database you reach over the network (Turso, a libSQL server, Cloudflare D1), because there is no local file to watch; a network filesystem (NFS, EFS), where SQLite's WAL doesn't work; serverless functions, which don't live long enough to watch; `:memory:` databases.

## Learn more

- [Docs](https://sqlive.kcrz.dev/docs): the whole API, use cases (live data over SSE, chat rooms, a job queue across processes), limits.
- [INTERNALS.md](https://github.com/kirill-dev-pro/sqlive/blob/main/INTERNALS.md): how it works, how it is tested, benchmarks.
- [examples/draw](https://github.com/kirill-dev-pro/sqlive/tree/main/examples/draw): the shared board on [sqlive.kcrz.dev](https://sqlive.kcrz.dev), `bun dev` to run it.

Status: a prototype, tested on macOS and running on Linux. MIT license. [Русский](README.ru.md).
