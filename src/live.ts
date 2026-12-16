// A subscription to a live query: its current rows, row events by callback or async iteration.

import { diff } from "./diff.ts";
import type { Engine, Subscriber } from "./engine.ts";
import { type Params, type Row, keyIdentity } from "./util.ts";

/** A row that is new to the result, at `newIndex`. */
export interface RowAdded<R> {
  kind: "added";
  row: R;
  newIndex: number;
  seq: number;
}
/** A row of the result that changed or moved: `previous` before, from `oldIndex` to `newIndex`. */
export interface RowChanged<R> {
  kind: "changed";
  row: R;
  previous: R;
  oldIndex: number;
  newIndex: number;
  seq: number;
}
/** A row that left the result, from `oldIndex`. */
export interface RowRemoved<R> {
  kind: "removed";
  row: R;
  oldIndex: number;
  seq: number;
}
/**
 * A change to the result, Firestore-shaped: applied in order, each index is into the list as the
 * events before it in its batch left it. `seq` is the change log position the new result is as of.
 */
export type RowEvent<R> = RowAdded<R> | RowChanged<R> | RowRemoved<R>;

export interface WatchOptions<R> {
  /**
   * Identifies a row across results, so that a row whose values change is one `changed` event
   * rather than a `removed` and an `added`. Without it, rows are told apart by their whole content.
   */
  key?: (row: R) => unknown;
  /** The new rows, after the batch of events that made them. */
  onValue?: (rows: readonly R[], events: readonly RowEvent<R>[]) => void;
  onAdded?: (event: RowAdded<R>) => void;
  onChanged?: (event: RowChanged<R>) => void;
  onRemoved?: (event: RowRemoved<R>) => void;
  /** The query stopped: it failed to run, or the database closed. */
  onError?: (error: unknown) => void;
}

export type LiveStatus = "live" | "closed" | "error";

interface Reader<R> {
  queue: RowEvent<R>[];
  wake?: () => void;
}

export class LiveQuery<R = Row> implements Subscriber, AsyncIterable<RowEvent<R>>, Disposable {
  readonly sql: string;
  readonly params: Params | undefined;
  #engine: Engine;
  #options: WatchOptions<R>;
  #rows: R[] = [];
  #initial: R[] = [];
  #ids: string[] = [];
  #sigs: string[] = [];
  #status: LiveStatus = "live";
  #error: unknown;
  #readers = new Set<Reader<R>>();

  constructor(engine: Engine, sql: string, params: Params | undefined, options: WatchOptions<R> = {}) {
    this.#engine = engine;
    this.sql = sql;
    this.params = params;
    this.#options = options;
  }

  /** The current result. Each batch replaces the array; arrays already handed out do not change. */
  get data(): readonly R[] {
    return this.#rows;
  }
  /** The first result. */
  get initialData(): readonly R[] {
    return this.#initial;
  }
  get status(): LiveStatus {
    return this.#status;
  }
  get error(): unknown {
    return this.#error;
  }

  #identities(rows: R[], sigs: string[]): string[] {
    const key = this.#options.key;
    return key ? rows.map((r) => keyIdentity(key(r))) : sigs;
  }

  /** @internal */
  _init(rows: Row[], sigs: string[]): void {
    this.#rows = this.#initial = rows as R[];
    this.#sigs = sigs;
    this.#ids = this.#identities(rows as R[], sigs);
  }

  /** @internal */
  _apply(rows: Row[], sigs: string[], seq: number): void {
    if (this.#status !== "live") return;
    const next = rows as R[];
    const ids = this.#identities(next, sigs);
    const prev = this.#rows;
    const events: RowEvent<R>[] = diff(this.#ids, ids, this.#sigs, sigs).map((c) =>
      c.kind === "removed"
        ? { kind: "removed", row: prev[c.oldRow]!, oldIndex: c.oldIndex, seq }
        : c.kind === "added"
          ? { kind: "added", row: next[c.newRow]!, newIndex: c.newIndex, seq }
          : { kind: "changed", row: next[c.newRow]!, previous: prev[c.oldRow]!, oldIndex: c.oldIndex, newIndex: c.newIndex, seq },
    );
    this.#rows = next;
    this.#sigs = sigs;
    this.#ids = ids;
    if (!events.length) return;
    const o = this.#options;
    for (const e of events) {
      if (e.kind === "added") o.onAdded?.(e);
      else if (e.kind === "removed") o.onRemoved?.(e);
      else o.onChanged?.(e);
    }
    o.onValue?.(next, events);
    for (const r of this.#readers) {
      r.queue.push(...events);
      r.wake?.();
    }
  }

  /** @internal */
  _fail(error: unknown): void {
    if (this.#status !== "live") return;
    this.#status = "error";
    this.#error = error;
    this.#options.onError?.(error);
    for (const r of this.#readers) r.wake?.();
  }

  /** Stops the subscription. Loops over it end once they have read what was delivered before. */
  close(): void {
    if (this.#status !== "live") return;
    this.#status = "closed";
    this.#engine.unsubscribe(this.sql, this.params, this);
    for (const r of this.#readers) r.wake?.();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  /**
   * Row events from now on, until the subscription closes (or fails, which throws). Each loop reads
   * its own copy of the events; leaving a loop stops that loop only.
   */
  [Symbol.asyncIterator](): AsyncIterator<RowEvent<R>> {
    const reader: Reader<R> = { queue: [] };
    this.#readers.add(reader);
    return {
      next: async (): Promise<IteratorResult<RowEvent<R>>> => {
        for (;;) {
          if (reader.queue.length) return { value: reader.queue.shift()!, done: false };
          if (this.#status === "error") {
            this.#readers.delete(reader);
            throw this.#error;
          }
          if (this.#status === "closed") {
            this.#readers.delete(reader);
            return { value: undefined, done: true };
          }
          await new Promise<void>((resolve) => (reader.wake = resolve));
          reader.wake = undefined;
        }
      },
      return: async (): Promise<IteratorResult<RowEvent<R>>> => {
        this.#readers.delete(reader);
        return { value: undefined, done: true };
      },
    };
  }
}
