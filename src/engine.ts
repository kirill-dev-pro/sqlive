// The engine: one connection of its own that reads the change log after each commit, works out which
// live queries the commit can have changed, re-runs those in one snapshot, and hands the new results
// to their subscribers.
//
// Matching a commit to a query has three levels, each skipping more work, none ever missing a change:
//
//   1. tables  - a query is reached only by commits to tables it reads;
//   2. columns - an UPDATE reaches it only if it changed a column the query reads (or a rowid);
//   3. rows    - for a monotone query (see analyze.ts) reached through one table only, sqlive runs the
//                query itself over a stand-in for that table holding just the changed rows, as they
//                were before the commits and as they are now. If neither version yields a row, the
//                query's result cannot have changed.
//
// A query reached past all three runs again, and its subscribers get the difference. Queries with the
// same statement and parameters share one run.

import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { DatabaseSync, constants, type StatementSync } from "node:sqlite";
import { Refused, readSet, shape } from "./analyze.ts";
import { Op, ensureCapture, ensureInternal, heartbeat, oldTable, register, unregister } from "./capture.ts";
import { type TableInfo, introspect, tableBody } from "./schema.ts";
import { type Slot, encodeParameters, rewriteParameters } from "./params.ts";
import { type Params, type Row, bind, ident, paramsIdentity, signature, statementBody } from "./util.ts";

/**
 * Bun's fs.watch says nothing of the writes a connection makes to a WAL file it keeps open (seen on
 * macOS), so a commit from another connection would wait for the poll. Under Bun the poll is the way
 * to hear of such commits, and it looks often: a look is one PRAGMA data_version.
 */
const UNHEARD_WRITES = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

/** How long after a write to the WAL file sqlive keeps looking for the commit, every millisecond. */
const HOT_MS = 12;

/** The file's inode, or undefined if there is no file. */
function inode(file: string): number | undefined {
  try {
    return fs.statSync(file).ino;
  } catch {
    return undefined;
  }
}

export interface EngineOptions {
  /** How often to check for commits the file watch may have missed, in ms. Default 1000; 5 under Bun. */
  pollMs?: number;
  /** Watch the WAL file to hear of commits at once. Default true. */
  watchFile?: boolean;
  /** How often this watcher records its place in the log and prunes it, in ms. Default 2000. */
  heartbeatMs?: number;
  /** After how long without a heartbeat another watcher's place is dropped, in ms. Default 60000. */
  staleMs?: number;
}

export interface Stats {
  /** Times the log was read in a snapshot. */
  cycles: number;
  /** Log rows read (one per changed row). */
  changes: number;
  /** Query runs, first runs included. */
  runs: number;
  /** Runs whose result was the same as the last. */
  unchanged: number;
  /** Queries a commit touched a table of, skipped because it changed no column they read. */
  skippedByColumns: number;
  /** Queries skipped because no changed row passes their filters and joins. */
  skippedByRows: number;
  /** Row tests run (one per query and version set). */
  rowTests: number;
  /** Statements that ran the row tests of many subscriptions to one statement at once. */
  rowTestBatches: number;
}

/** What one subscription to a query is told. */
export interface Subscriber {
  _init(rows: Row[], sigs: string[]): void;
  _apply(rows: Row[], sigs: string[], seq: number): void;
  _fail(error: unknown): void;
}

interface Stand {
  name: string;
  loadOld: StatementSync;
  loadCurrent: StatementSync;
  clear: StatementSync;
}

interface Batch {
  stmt: StatementSync;
  slots: Slot[];
}

interface TableState {
  id: number;
  info: TableInfo;
  /** A stand-in table for row tests; null if it cannot be made, with why. */
  stand?: Stand | null;
  standWhy?: string;
}

interface Tracked {
  table: TableState;
  /** The columns the query reads, as bits of a change's column mask. */
  mask: bigint;
  columns: string[];
  /** The query run over the table's stand-in, if rows can be tested on their own. */
  rowTest?: StatementSync;
  why?: string;
}

interface Analysis {
  body: string;
  stmt: StatementSync;
  tracked: Map<string, Tracked>;
  notMonotone?: string;
}

interface Query extends Analysis {
  key: string;
  sql: string;
  params: Params | undefined;
  ran: boolean;
  rows: Row[];
  sigs: string[];
  error?: unknown;
  subs: Set<Subscriber>;
}

type Entry = { seq: bigint; tbl: bigint; op: bigint; old_rid: bigint | null; new_rid: bigint | null; mask: bigint | null };

interface TableChange {
  entries: Entry[];
  /** Rows came or went (an insert, a delete, a rowid moved). */
  rows: boolean;
  /** Columns any update changed. */
  mask: bigint;
  /** A REPLACE may have deleted rows the log cannot name. */
  displaced: boolean;
}

export interface Explanation {
  tables: { table: string; columns: string[]; rowTest: true | string }[];
}

export class Engine {
  readonly reader: DatabaseSync;
  readonly stats: Stats = { cycles: 0, changes: 0, runs: 0, unchanged: 0, skippedByColumns: 0, skippedByRows: 0, rowTests: 0, rowTestBatches: 0 };

  readonly #path: string;
  readonly #id = randomUUID();
  readonly #pollMs: number;
  readonly #watchFiles: boolean;
  readonly #heartbeatMs: number;
  readonly #staleMs: number;
  readonly #queries = new Map<string, Query>();
  readonly #tables = new Map<string, TableState>();
  readonly #volatile = new Set<string>();
  readonly #outbox: (() => void)[] = [];
  readonly #batches = new Map<string, Batch | null>();

  #started = false;
  #closed = false;
  #lastSeq = 0;
  #dataVersion = -1;
  #schemaVersion = -1;
  #schemaSig = "";
  #fullNext = false;
  #cycling = false;
  #again = false;
  #scheduled = false;
  #draining = false;
  #lastBeat = 0;
  #fresh: Query[] = [];
  #fileWatcher?: fs.FSWatcher;
  #poll?: NodeJS.Timeout;
  #beat?: NodeJS.Timeout;
  #settle: NodeJS.Timeout[] = [];
  /** Looks every millisecond while a commit that wrote the WAL may still be becoming visible. */
  #hot?: NodeJS.Timeout;
  #hotUntil = 0;

  #readLog!: StatementSync;
  #readSelf!: StatementSync;
  #readDataVersion!: StatementSync;
  #readSchemaVersion!: StatementSync;
  #readSchemaSig!: StatementSync;

  constructor(path: string, options: EngineOptions = {}) {
    this.#path = path;
    this.#pollMs = options.pollMs ?? (UNHEARD_WRITES ? 5 : 1000);
    this.#watchFiles = options.watchFile ?? true;
    this.#heartbeatMs = options.heartbeatMs ?? 2000;
    this.#staleMs = options.staleMs ?? 60_000;
    this.reader = new DatabaseSync(path);
    this.reader.exec("PRAGMA busy_timeout = 5000");
  }

  /** Marks a function as one whose value no commit changes, so that queries calling it are refused. */
  markVolatile(name: string): void {
    this.#volatile.add(name.toLowerCase());
  }

  #start(): void {
    if (this.#started) return;
    if (this.#closed) throw new Error("the database is closed");
    const r = this.reader;
    ensureInternal(r);
    this.#readLog = r.prepare("SELECT seq, tbl, op, old_rid, new_rid, mask FROM main._sqlive_log WHERE seq > ? ORDER BY seq");
    this.#readLog.setReadBigInts(true);
    this.#readSelf = r.prepare("SELECT 1 FROM main._sqlive_watchers WHERE id = ?");
    this.#readDataVersion = r.prepare("PRAGMA data_version");
    this.#readSchemaVersion = r.prepare("PRAGMA schema_version");
    this.#readSchemaSig = r.prepare(
      "SELECT group_concat(type || char(31) || name || char(31) || coalesce(sql, ''), char(30)) AS s FROM (SELECT type, name, sql FROM main.sqlite_schema WHERE name NOT LIKE '\\_sqlive\\_%' ESCAPE '\\' ORDER BY type, name)",
    );
    this.#lastSeq = register(r, this.#id);
    this.#schemaVersion = this.#readSchema();
    this.#schemaSig = this.#readSig();
    this.#dataVersion = -1;
    this.#lastBeat = Date.now();
    this.#beat = setInterval(() => this.#heartbeat(), this.#heartbeatMs).unref();
    this.#watchFile();
    this.#poll = setInterval(() => this.poke(), this.#pollMs);
    if (this.#fileWatcher) this.#poll.unref();
    this.#started = true;
  }

  #stop(): void {
    if (!this.#started) return;
    this.#started = false;
    clearInterval(this.#beat);
    clearInterval(this.#poll);
    for (const t of this.#settle) clearTimeout(t);
    clearInterval(this.#hot);
    this.#hot = undefined;
    this.#fileWatcher?.close();
    this.#fileWatcher = undefined;
    for (const t of this.#tables.values()) this.#dropStand(t);
    this.#tables.clear();
    try {
      unregister(this.reader, this.#id);
    } catch {
      // A busy database: the entry goes stale and another watcher drops it.
    }
  }

  close(): void {
    if (this.#closed) return;
    for (const q of this.#queries.values()) for (const s of q.subs) s._fail(new Error("the database was closed"));
    this.#queries.clear();
    this.#stop();
    this.#closed = true;
    this.reader.close();
  }

  #watchFile(): void {
    if (!this.#watchFiles || this.#closed) return;
    const wal = `${this.#path}-wal`;
    try {
      const ino = inode(wal);
      // A commit in WAL mode always writes this file, from any connection or process.
      const w = fs.watch(wal, (event) => {
        this.#walWritten();
        // libuv on macOS names any write that does not grow the file a "rename", and SQLite writes so
        // whenever it reuses the WAL from its start after a checkpoint: the same file, still watched.
        if (event === "rename" && inode(wal) !== ino) {
          // The file was replaced (or removed): watch the new one.
          w.close();
          if (this.#fileWatcher === w) this.#fileWatcher = undefined;
          setTimeout(() => {
            if (this.#started && !this.#fileWatcher) this.#watchFile();
          }, 20).unref();
        }
      });
      w.on("error", () => {
        w.close();
        if (this.#fileWatcher === w) this.#fileWatcher = undefined;
        this.#poll?.ref();
      });
      this.#fileWatcher = w;
      this.#poll?.unref();
      // libuv registers the watch on the loop's next poll; a commit before that makes no event, so
      // look once after it.
      setImmediate(() => this.poke());
    } catch {
      // No WAL file to watch: the poll is what hears of commits, and keeps the process alive.
      this.#fileWatcher = undefined;
      this.#poll?.ref();
    }
  }

  /**
   * The WAL file was written. A commit writes its pages there first and becomes visible only after
   * (once they are synced, the WAL index in -shm names the new end), and writes to the memory-mapped
   * index make no file event. So a look at once can come too early and find nothing, with no write
   * left to wake it: look again every millisecond for HOT_MS after the last write, which a commit synced
   * through the drive's cache (F_FULLFSYNC, about 4 ms) still fits in, then at 30 and 150 ms for a slow
   * disk. Each look is one PRAGMA data_version.
   */
  #walWritten(): void {
    this.poke();
    this.#hotUntil = performance.now() + HOT_MS;
    this.#hot ??= setInterval(() => {
      if (performance.now() > this.#hotUntil) {
        clearInterval(this.#hot);
        this.#hot = undefined;
      } else this.poke();
    }, 1).unref();
    for (const t of this.#settle) clearTimeout(t);
    this.#settle = [30, 150].map((ms) => setTimeout(() => this.poke(), ms).unref());
  }

  #readSchema(): number {
    return (this.#readSchemaVersion.get() as { schema_version: number }).schema_version;
  }

  #readSig(): string {
    return ((this.#readSchemaSig.get() as { s: string | null }).s ?? "") as string;
  }

  /** Runs a cycle soon, once however many times it is asked for before it runs. */
  poke(): void {
    if (this.#scheduled || this.#closed || !this.#started) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      try {
        this.cycle();
      } catch (e) {
        // The database was busy or failed: try again shortly.
        setTimeout(() => this.poke(), 50).unref();
        process.emitWarning(`sqlive: a cycle failed: ${(e as Error).message}`);
      }
    });
  }

  // ---- Queries ---------------------------------------------------------------------------------

  #table(name: string, install: boolean): TableState {
    const lower = name.toLowerCase();
    let t = this.#tables.get(lower);
    if (t) return t;
    if (!install) return { id: -1, info: introspect(this.reader, name) };
    const { id, info } = ensureCapture(this.reader, name);
    t = { id, info };
    this.#tables.set(lower, t);
    return t;
  }

  #dropStand(t: TableState): void {
    for (const k of [...this.#batches.keys()]) if (k.startsWith(`${t.id}\u0000`)) this.#batches.delete(k);
    if (t.stand) {
      try {
        this.reader.exec(`DROP TABLE IF EXISTS temp.${ident(t.stand.name)}`);
      } catch {
        // Nothing to do: the connection is closing.
      }
    }
    t.stand = undefined;
  }

  /** A temporary table made from the table's own CREATE TABLE, so that types and collations are the same. */
  #stand(t: TableState): Stand | null {
    if (t.stand !== undefined) return t.stand;
    const r = this.reader;
    const name = `_sqlive_stand_${t.id}`;
    const N = `temp.${ident(name)}`;
    const cols = t.info.stored.map(ident).join(", ");
    try {
      r.exec(`DROP TABLE IF EXISTS ${N}`);
      r.exec(`CREATE TEMP TABLE ${ident(name)} ${tableBody(t.info.sql)}`);
      // The table's own indexes (on columns), so that a test over many changed rows seeks as the query does.
      t.info.indexes.forEach((cols, i) => r.exec(`CREATE INDEX temp.${ident(`${name}_${i}`)} ON ${ident(name)}(${cols})`));
      t.stand = {
        name,
        loadOld: r.prepare(
          `INSERT INTO ${N}(rowid, ${cols}) SELECT l.old_rid, ${t.info.stored.map((c) => `o.${ident(c)}`).join(", ")} FROM main._sqlive_log AS l JOIN main.${ident(oldTable(t.id))} AS o ON o.seq = l.seq WHERE l.seq IN (SELECT value FROM json_each(?))`,
        ),
        loadCurrent: r.prepare(`INSERT INTO ${N}(rowid, ${cols}) SELECT rowid, ${cols} FROM main.${ident(t.info.name)} WHERE rowid IN (SELECT value FROM json_each(?))`),
        clear: r.prepare(`DELETE FROM ${N}`),
      };
    } catch (e) {
      t.stand = null;
      t.standWhy = `its stand-in table could not be made (${(e as Error).message})`;
    }
    return t.stand;
  }

  /** A CTE named as the table, over its stand-in: statements after it read the stand-in instead. */
  #standIn(t: TableState, stand: Stand): string {
    const names = new Set(t.info.columns.map((c) => c.toLowerCase()));
    const aliases = ["rowid", "oid", "_rowid_"]
      .filter((a) => !names.has(a))
      .map((a) => `rowid AS ${a}, `)
      .join("");
    return `${ident(t.info.name)} AS (SELECT ${aliases}* FROM temp.${ident(stand.name)})`;
  }

  /** Compiles a test, or says why it cannot be one: it must not read the real table anywhere. */
  #compileTest(t: TableState, sql: string): StatementSync | string {
    let leaks = false;
    const name = t.info.name.toLowerCase();
    this.reader.setAuthorizer((code, a, _b, db) => {
      if (code === constants.SQLITE_READ && (a ?? "").toLowerCase() === name && db !== "temp") leaks = true;
      return constants.SQLITE_OK;
    });
    let stmt: StatementSync;
    try {
      stmt = this.reader.prepare(sql);
    } catch (e) {
      return `its row test does not compile (${(e as Error).message})`;
    } finally {
      this.reader.setAuthorizer(null);
    }
    if (leaks) return `it reads ${t.info.name} through a view or a qualified name, where a stand-in cannot reach`;
    return stmt;
  }

  /** The statement run over a stand-in for one of its tables, if it reads that table nowhere else. */
  #rowTest(body: string, t: TableState): StatementSync | string {
    const stand = this.#stand(t);
    if (!stand) return t.standWhy!;
    return this.#compileTest(t, `WITH ${this.#standIn(t, stand)} SELECT 1 FROM (\n${body}\n) LIMIT 1`);
  }

  /**
   * The row test of every subscription to one statement in one run: their parameters are rows of a
   * CTE, and the statement runs correlated to each. Null where the statement cannot take columns for
   * its parameters (a parameter in LIMIT, say): then each is tested on its own.
   */
  #batch(t: TableState, body: string): Batch | null {
    const key = `${t.id}\u0000${body}`;
    let b = this.#batches.get(key);
    if (b !== undefined) return b;
    b = null;
    const stand = this.#stand(t);
    const rewritten = stand ? rewriteParameters(body) : null;
    if (stand && rewritten) {
      const cols = rewritten.slots.map((_, i) => `, p${i + 1}`).join("");
      const values = rewritten.slots.map((_, i) => `, json_extract(value, '$[${i + 1}]')`).join("");
      const sql = `WITH ${this.#standIn(t, stand)}, "_sqlive_p"(k${cols}) AS (SELECT json_extract(value, '$[0]')${values} FROM json_each(?))
        SELECT k FROM "_sqlive_p" WHERE EXISTS (SELECT 1 FROM (\n${rewritten.sql}\n))`;
      const stmt = this.#compileTest(t, sql);
      if (typeof stmt !== "string") b = { stmt, slots: rewritten.slots };
    }
    this.#batches.set(key, b);
    return b;
  }

  #analyze(sql: string, params: Params | undefined, install: boolean): Analysis {
    const body = statementBody(sql);
    const rs = readSet(this.reader, body, params, this.#volatile);
    try {
      this.reader.prepare(`SELECT 1 FROM (\n${body}\n)`);
    } catch (e) {
      throw new Refused(`it is not a single SELECT statement (${(e as Error).message})`);
    }
    const sh = shape(this.reader, body, params);
    let notMonotone = sh.notMonotone;
    if (!notMonotone && rs.tableFunctions > 0) notMonotone = "it reads a table-valued function";
    if (!notMonotone && sh.loops !== rs.tables.size) notMonotone = "it reads some table more than once";
    const tracked = new Map<string, Tracked>();
    for (const [lower, read] of rs.tables) {
      const table = this.#table(read.name, install);
      let mask = 0n;
      for (const c of read.columns) {
        const bit = table.info.bits.get(c);
        mask |= bit === undefined ? (1n << 63n) - 1n : 1n << BigInt(bit);
      }
      const t: Tracked = { table, mask, columns: [...read.columns] };
      if (notMonotone) t.why = notMonotone;
      else if (table.info.withoutRowid) t.why = `${table.info.name} is a WITHOUT ROWID table`;
      else if (table.info.uniqueOnExpression) t.why = `${table.info.name} has a unique index on an expression, so a REPLACE can delete rows the log cannot name`;
      else if (!install) t.why = undefined;
      else {
        const test = this.#rowTest(body, table);
        if (typeof test === "string") t.why = test;
        else t.rowTest = test;
      }
      tracked.set(lower, t);
    }
    return notMonotone ? { body, stmt: rs.stmt, tracked, notMonotone } : { body, stmt: rs.stmt, tracked };
  }

  explain(sql: string, params?: Params): Explanation {
    const a = this.#analyze(sql, params, false);
    return {
      tables: [...a.tracked.values()].map((t) => ({ table: t.table.info.name, columns: t.columns, rowTest: t.why ?? true })),
    };
  }

  /** Adds a subscriber to the query, starting it if it is new. Its first result arrives before this returns. */
  subscribe(sql: string, params: Params | undefined, sub: Subscriber): void {
    this.#start();
    const key = `${sql}\u0000${paramsIdentity(params)}`;
    const existing = this.#queries.get(key);
    if (existing) {
      // Bring the shared query up to date, so the new subscriber starts from the latest commit.
      this.cycle();
      existing.subs.add(sub);
      sub._init(existing.rows, existing.sigs);
      return;
    }
    let q: Query;
    try {
      q = { ...this.#analyze(sql, params, true), key, sql, params, ran: false, rows: [], sigs: [], subs: new Set([sub]) };
    } catch (e) {
      if (this.#queries.size === 0) this.#stop();
      throw e;
    }
    this.#queries.set(key, q);
    this.#fresh.push(q);
    this.cycle();
    if (q.error !== undefined) {
      this.#queries.delete(key);
      if (this.#queries.size === 0) this.#stop();
      throw q.error;
    }
  }

  unsubscribe(sql: string, params: Params | undefined, sub: Subscriber): void {
    const key = `${sql}\u0000${paramsIdentity(params)}`;
    const q = this.#queries.get(key);
    if (!q || !q.subs.delete(sub)) return;
    if (q.subs.size === 0) {
      this.#queries.delete(key);
      if (this.#queries.size === 0) this.#stop();
    }
  }

  // ---- The cycle -------------------------------------------------------------------------------

  /** Reads what was committed since the last cycle, and re-runs the queries it can have changed. */
  cycle(): void {
    if (this.#closed || !this.#started) return;
    if (this.#cycling) {
      this.#again = true;
      return;
    }
    const fresh = this.#fresh;
    if (!fresh.length && !this.#fullNext) {
      const dv = (this.#readDataVersion.get() as { data_version: number }).data_version;
      if (dv === this.#dataVersion) return;
    }
    this.#fresh = [];
    this.#cycling = true;
    this.stats.cycles++;
    const r = this.reader;
    const results: { q: Query; rows: Row[]; sigs: string[] }[] = [];
    const failed: { q: Query; error: unknown }[] = [];
    let schemaChanged = false;
    let dropped = false;
    try {
      // A commit after this read either is in the snapshot below or changes data_version again.
      this.#dataVersion = (this.#readDataVersion.get() as { data_version: number }).data_version;
      r.exec("BEGIN");
      try {
        const entries = this.#readLog.all(this.#lastSeq) as Entry[]; // takes the snapshot
        let full = this.#fullNext;
        this.#fullNext = false;
        if (!this.#readSelf.get(this.#id)) {
          // Another watcher took this one for dead and may have pruned log it had not read.
          full = dropped = true;
        }
        const sv = this.#readSchema();
        if (sv !== this.#schemaVersion) {
          this.#schemaVersion = sv;
          const sig = this.#readSig();
          if (sig !== this.#schemaSig) {
            this.#schemaSig = sig;
            full = schemaChanged = true;
          }
        }
        this.stats.changes += entries.length;
        const dirty = full ? new Set([...this.#queries.values()].filter((q) => q.ran)) : this.#match(entries);
        for (const q of [...dirty, ...fresh]) {
          if (!this.#queries.has(q.key)) continue;
          try {
            const rows = q.stmt.all(...(bind(q.params) as [])) as Row[];
            this.stats.runs++;
            results.push({ q, rows, sigs: rows.map(signature) });
          } catch (error) {
            failed.push({ q, error });
          }
        }
        if (entries.length) this.#lastSeq = Number(entries[entries.length - 1]!.seq);
        r.exec("COMMIT");
      } catch (e) {
        if (r.isTransaction) r.exec("ROLLBACK");
        throw e;
      }
    } finally {
      this.#cycling = false;
    }

    const seq = this.#lastSeq;
    for (const { q, rows, sigs } of results) {
      const first = !q.ran;
      const same = !first && q.sigs.length === sigs.length && q.sigs.every((s, i) => s === sigs[i]);
      q.rows = rows;
      q.sigs = sigs;
      q.ran = true;
      if (first) {
        for (const s of q.subs) s._init(rows, sigs);
        continue;
      }
      if (same) {
        this.stats.unchanged++;
        continue;
      }
      const subs = [...q.subs];
      this.#outbox.push(() => {
        for (const s of subs) s._apply(rows, sigs, seq);
      });
    }
    for (const { q, error } of failed) {
      q.error = error;
      if (!q.ran) continue; // subscribe() throws it
      this.#queries.delete(q.key);
      const subs = [...q.subs];
      this.#outbox.push(() => {
        for (const s of subs) s._fail(error);
      });
    }
    if (this.#queries.size === 0 && this.#fresh.length === 0) {
      // Every query failed: stop, unless a handler starts a new one.
      this.#drain();
      if (this.#queries.size === 0) this.#stop();
      return;
    }
    if (schemaChanged) this.#afterSchemaChange();
    if (dropped) this.#heartbeat(true);
    this.#drain();
    if (this.#again) {
      this.#again = false;
      this.poke();
    }
  }

  /** The queries the log's entries can have changed. */
  #match(entries: Entry[]): Set<Query> {
    const dirty = new Set<Query>();
    if (!entries.length) return dirty;
    const changes = new Map<number, TableChange>();
    for (const e of entries) {
      const tbl = Number(e.tbl);
      const op = Number(e.op);
      let c = changes.get(tbl);
      if (!c) changes.set(tbl, (c = { entries: [], rows: false, mask: 0n, displaced: false }));
      c.entries.push(e);
      if (op === Op.Update) {
        c.mask |= e.mask ?? 0n;
        if (e.old_rid !== e.new_rid) c.rows = true;
      } else c.rows = true;
      if (op === Op.Displaced) c.displaced = true;
    }
    const tests = new Map<number, { table: TableState; change: TableChange; queries: [Query, Tracked][] }>();
    for (const q of this.#queries.values()) {
      if (!q.ran) continue;
      let reached: Tracked | undefined;
      let count = 0;
      let seen = false;
      for (const t of q.tracked.values()) {
        const c = changes.get(t.table.id);
        if (!c) continue;
        seen = true;
        if (c.rows || (c.mask & t.mask) !== 0n || t.table.info.uniqueOnExpression) {
          count++;
          reached = t;
        }
      }
      if (count === 0) {
        if (seen) this.stats.skippedByColumns++;
        continue;
      }
      const change = count === 1 ? changes.get(reached!.table.id)! : undefined;
      if (change && reached!.rowTest && !change.displaced) {
        let group = tests.get(reached!.table.id);
        if (!group) tests.set(reached!.table.id, (group = { table: reached!.table, change, queries: [] }));
        group.queries.push([q, reached!]);
      } else dirty.add(q);
    }
    for (const { table, change, queries } of tests.values()) this.#testRows(table, change.entries, queries, dirty);
    return dirty;
  }

  /**
   * Runs each query over the changed rows of one table, first as they were before this batch of
   * commits, then as they are in the snapshot. A query that yields a row from either goes to `dirty`.
   */
  #testRows(table: TableState, entries: Entry[], queries: [Query, Tracked][], dirty: Set<Query>): void {
    // The version of each changed row before the batch: the old values of its first update or
    // delete, unless an earlier entry of the batch made the row. Later versions in between cannot
    // matter: the result goes from what the rows were to what they are.
    const made = new Set<bigint>();
    const before = new Map<bigint, bigint>();
    const touched = new Set<bigint>();
    for (const e of entries) {
      const op = Number(e.op);
      if (op === Op.Insert) {
        made.add(e.new_rid!);
        touched.add(e.new_rid!);
      } else {
        const rid = e.old_rid!;
        if (!made.has(rid) && !before.has(rid)) before.set(rid, e.seq);
        touched.add(rid);
        if (op === Op.Update) {
          made.add(e.new_rid!);
          touched.add(e.new_rid!);
        }
      }
    }
    const stand = table.stand!;
    const phases: [StatementSync, bigint[], boolean][] = [
      [stand.loadOld, [...before.values()], true],
      [stand.loadCurrent, [...touched], false],
    ];
    try {
      for (const [load, ids, exact] of phases) {
        if (!ids.length) continue;
        stand.clear.run();
        const loaded = Number(load.run(`[${ids.join(",")}]`).changes);
        // Old values gone (pruned, or the table's capture made again): test nothing, re-run.
        if (exact && loaded !== ids.length) throw new Error("old row versions are missing");
        // Subscriptions to one statement (rooms of a chat, say) are tested by one run of it.
        const byBody = new Map<string, [Query, Tracked][]>();
        for (const pair of queries) {
          if (dirty.has(pair[0])) continue;
          const list = byBody.get(pair[0].body);
          if (list) list.push(pair);
          else byBody.set(pair[0].body, [pair]);
        }
        for (const [body, members] of byBody) {
          const batch = members.length > 1 ? this.#batch(table, body) : null;
          const alone: [Query, Tracked][] = [];
          if (batch) {
            const rows: string[] = [];
            members.forEach((pair, k) => {
              const encoded = encodeParameters(batch.slots, pair[0].params);
              if (encoded === null) alone.push(pair);
              else rows.push(`[${k}${encoded ? `,${encoded}` : ""}]`);
            });
            if (rows.length) {
              this.stats.rowTests += rows.length;
              this.stats.rowTestBatches++;
              for (const { k } of batch.stmt.all(`[${rows.join(",")}]`) as { k: number }[]) dirty.add(members[k]![0]);
            }
          } else alone.push(...members);
          for (const [q, t] of alone) {
            this.stats.rowTests++;
            if (t.rowTest!.get(...(bind(q.params) as [])) !== undefined) dirty.add(q);
          }
        }
      }
      stand.clear.run();
    } catch {
      for (const [q] of queries) dirty.add(q);
      try {
        stand.clear.run();
      } catch {
        // The next test clears it first anyway.
      }
    }
    for (const [q] of queries) if (!dirty.has(q)) this.stats.skippedByRows++;
  }

  /** A table's columns may have changed: capture them anew and work out what each query reads. */
  #afterSchemaChange(): void {
    for (const t of this.#tables.values()) this.#dropStand(t);
    this.#tables.clear();
    for (const q of [...this.#queries.values()]) {
      try {
        const a = this.#analyze(q.sql, q.params, true);
        q.body = a.body;
        q.stmt = a.stmt;
        q.tracked = a.tracked;
        q.notMonotone = a.notMonotone;
      } catch (error) {
        this.#queries.delete(q.key);
        const subs = [...q.subs];
        this.#outbox.push(() => {
          for (const s of subs) s._fail(error);
        });
      }
    }
    // Writes between the snapshot and the new triggers may carry stale column masks: run all again.
    this.#fullNext = true;
    this.poke();
  }

  #heartbeat(force = false): void {
    if (!this.#started || this.#closed || this.#cycling) return;
    const now = Date.now();
    if (!force && now - this.#lastBeat < this.#heartbeatMs) return;
    this.#lastBeat = now;
    try {
      if (!heartbeat(this.reader, this.#id, this.#lastSeq, this.#staleMs)) {
        this.#fullNext = true;
        this.poke();
      }
    } catch {
      // Busy: the next heartbeat tries again.
    }
  }

  #drain(): void {
    if (this.#draining) return;
    this.#draining = true;
    try {
      while (this.#outbox.length) {
        const deliver = this.#outbox.shift()!;
        try {
          deliver();
        } catch (e) {
          process.nextTick(() => {
            throw e;
          });
        }
      }
    } finally {
      this.#draining = false;
    }
  }
}
