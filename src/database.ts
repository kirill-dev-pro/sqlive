// The entry point: a SQLite database file with live queries on it.

import { DatabaseSync, type StatementResultingChanges, type StatementSync } from "node:sqlite";
import { Engine, type EngineOptions, type Explanation, type Stats } from "./engine.ts";
import { LiveQuery, type WatchOptions } from "./live.ts";
import { uninstall } from "./capture.ts";
import type { Params, Row } from "./util.ts";

export interface LiveDatabaseOptions extends EngineOptions {}

type Value = null | number | bigint | string | NodeJS.ArrayBufferView;

export class LiveDatabase {
  /**
   * The connection writes go through. Writes made on it directly (or by any other connection or
   * process) reach live queries too; the methods below only make them reach them sooner.
   */
  readonly writer: DatabaseSync;
  readonly #engine: Engine;
  readonly #statements = new Map<string, StatementSync>();

  constructor(path: string, options: LiveDatabaseOptions = {}) {
    if (path === "" || path === ":memory:" || path.startsWith("file::memory:")) {
      throw new Error("sqlive needs a database file: live queries read it on a connection of their own");
    }
    this.writer = new DatabaseSync(path);
    this.writer.exec("PRAGMA busy_timeout = 5000");
    // Readers then never block the writer, and each commit writes the WAL file sqlive watches.
    this.writer.exec("PRAGMA journal_mode = WAL");
    this.#engine = new Engine(path, options);
  }

  #prepare(sql: string): StatementSync {
    let s = this.#statements.get(sql);
    if (!s) {
      s = this.writer.prepare(sql);
      if (this.#statements.size > 200) this.#statements.clear();
      this.#statements.set(sql, s);
    }
    return s;
  }

  exec(sql: string): void {
    try {
      this.writer.exec(sql);
    } finally {
      this.#engine.poke();
    }
  }

  run(sql: string, ...params: Value[]): StatementResultingChanges {
    try {
      return this.#prepare(sql).run(...params);
    } finally {
      this.#engine.poke();
    }
  }

  all<R = Row>(sql: string, ...params: Value[]): R[] {
    return this.#prepare(sql).all(...params) as R[];
  }

  get<R = Row>(sql: string, ...params: Value[]): R | undefined {
    return this.#prepare(sql).get(...params) as R | undefined;
  }

  /** Runs `fn` in one write transaction: its writes reach live queries together, as one commit. */
  transaction<T>(fn: () => T): T {
    this.writer.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.writer.exec("COMMIT");
      return out;
    } catch (e) {
      if (this.writer.isTransaction) this.writer.exec("ROLLBACK");
      throw e;
    } finally {
      this.#engine.poke();
    }
  }

  /** Registers a function on both connections. A function that is not deterministic cannot be watched. */
  function(name: string, options: { deterministic?: boolean; varargs?: boolean }, fn: (...args: any[]) => any): void {
    this.writer.function(name, options, fn);
    this.#engine.reader.function(name, options, fn);
    if (!options.deterministic) this.#engine.markVolatile(name);
  }

  /**
   * Makes a SELECT live. Its first result is in `data` when this returns; later commits that can
   * change it re-run it, and the differences arrive as row events. Throws `Refused`, with the
   * reason, for a statement no commit can account for (random(), the clock, temporary tables...).
   */
  watch<R = Row>(sql: string, params?: Params, options?: WatchOptions<R>): LiveQuery<R> {
    const live = new LiveQuery<R>(this.#engine, sql, params, options);
    this.#engine.subscribe(sql, params, live);
    return live;
  }

  /** What sqlive tracks for a statement: its tables and columns, and whether changed rows are tested on their own. */
  explain(sql: string, params?: Params): Explanation {
    return this.#engine.explain(sql, params);
  }

  /** Handles every commit made so far now, rather than when the file watch or poll notices. */
  sync(): void {
    this.#engine.cycle();
  }

  get stats(): Readonly<Stats> {
    return { ...this.#engine.stats };
  }

  /** Removes sqlive's triggers and tables from the database file. */
  uninstall(): void {
    uninstall(this.writer);
  }

  close(): void {
    this.#engine.close();
    this.writer.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }
}
