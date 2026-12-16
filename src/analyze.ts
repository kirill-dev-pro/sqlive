// What a statement reads, found as SQLite compiles it, and whether its shape lets a changed row be
// tested on its own.
//
// The authorizer reports every table and column a statement reads, through views, CTEs and
// subqueries, and every function it calls. A commit can only change the result by changing one of
// those tables, and an UPDATE can only change it by changing one of those columns (or a rowid).
//
// A finer test applies to a "monotone" statement: inner joins of tables that each appear once, with
// filters, projection, DISTINCT, ORDER BY and LIMIT, but no aggregate, window, subquery, compound,
// outer join or OFFSET. Its result is a function of the set of joined rows that pass its filters, so
// when a commit changes only one of its tables, the result can change only if some version of a
// changed row (before or after) joins and passes the filters. sqlive tests exactly that by running
// the statement itself over a copy of the table that holds only those versions (see engine.ts).
// The plan (EXPLAIN QUERY PLAN and the bytecode) shows the shape; anything it does not recognise
// counts as not monotone, which only costs a re-run.

import { constants, type DatabaseSync, type StatementSync } from "node:sqlite";
import { schemaObject, tempObjectExists } from "./schema.ts";
import { bind } from "./util.ts";
import type { Params } from "./util.ts";

export class Refused extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`sqlive cannot watch this query: ${reason}`);
    this.name = "Refused";
    this.reason = reason;
  }
}

const ACTION_NAMES = new Map<number, string>(
  Object.entries(constants)
    .filter(([k]) => k.startsWith("SQLITE_") && !k.startsWith("SQLITE_CHANGESET") && !["SQLITE_OK", "SQLITE_DENY", "SQLITE_IGNORE"].includes(k))
    .map(([k, v]) => [v as number, k.slice(7)]),
);

/** Table-valued functions built into SQLite that read nothing but their arguments. */
const PURE_TABLE_FUNCTIONS = new Set(["json_each", "json_tree", "jsonb_each", "jsonb_tree", "generate_series"]);
/** Functions whose value does not follow from the database, so no commit says when it changes. */
const VOLATILE = new Set(["random", "randomblob", "changes", "total_changes", "last_insert_rowid", "current_time", "current_date", "current_timestamp", "load_extension", "sqlite_offset"]);
const TIME_FUNCTIONS = new Set(["date", "time", "datetime", "julianday", "unixepoch", "strftime", "timediff"]);

export interface TableRead {
  /** The table's name as the schema spells it. */
  name: string;
  /** Columns read, lower case. Empty when only the table's rows (or rowids) are counted or used. */
  columns: Set<string>;
}

export interface ReadSet {
  stmt: StatementSync;
  /** Tables read, by lower-case name. */
  tables: Map<string, TableRead>;
  /** Whether some table is read through a view, where a probe's stand-in table cannot reach. */
  throughView: boolean;
  /** Table-valued functions the statement reads from. */
  tableFunctions: number;
}

/** Whether a time function in this statement can read the clock ('now', or no time value at all). */
function readsClock(sql: string, params: Params | undefined): boolean {
  if (/'\s*now\s*'/i.test(sql)) return true;
  const values = params === undefined ? [] : Array.isArray(params) ? params : Object.values(params);
  if (values.some((v) => typeof v === "string" && v.trim().toLowerCase() === "now")) return true;
  if (/\b(date|time|datetime|julianday|unixepoch)\s*\(\s*\)/i.test(sql)) return true;
  return /\bstrftime\s*\(\s*('[^']*'|\?\d*|[:@$][\w]+)\s*\)/i.test(sql);
}

/**
 * Compiles the statement on `db` and records what it reads. Throws `Refused` for anything a commit
 * cannot account for: writes, PRAGMAs, temporary or attached tables, virtual tables, the clock and
 * random numbers.
 */
export function readSet(db: DatabaseSync, sql: string, params: Params | undefined, volatileFunctions: ReadonlySet<string>): ReadSet {
  const reads: { table: string; column: string; db: string; via: string }[] = [];
  const functions = new Set<string>();
  let refused: string | undefined;
  db.setAuthorizer((code, a, b, dbName, via) => {
    switch (code) {
      case constants.SQLITE_SELECT:
      case constants.SQLITE_RECURSIVE:
        break;
      case constants.SQLITE_READ:
        reads.push({ table: a ?? "", column: b ?? "", db: dbName ?? "", via: via ?? "" });
        break;
      case constants.SQLITE_FUNCTION:
        functions.add((b ?? "").toLowerCase());
        break;
      default:
        refused ??= `it is not a read-only SELECT (it needs ${ACTION_NAMES.get(code) ?? code}${a ? ` on ${a}` : ""})`;
    }
    return constants.SQLITE_OK;
  });
  let stmt: StatementSync;
  try {
    stmt = db.prepare(sql);
  } finally {
    db.setAuthorizer(null);
  }
  if (refused) throw new Refused(refused);

  for (const f of functions) {
    if (VOLATILE.has(f) || volatileFunctions.has(f)) throw new Refused(`it calls ${f}(), whose value no commit changes`);
    if (TIME_FUNCTIONS.has(f) && readsClock(sql, params)) throw new Refused(`it calls ${f}() on the current time, which no commit changes`);
  }

  const tables = new Map<string, TableRead>();
  let throughView = false;
  const tableFunctions = new Set<string>();
  for (const r of reads) {
    const lower = r.table.toLowerCase();
    if (lower.startsWith("_sqlive_")) throw new Refused(`it reads ${r.table}, which is sqlive's own`);
    if (r.db === "temp" || (r.db === "" && tempObjectExists(db, r.table))) throw new Refused(`it reads the temporary table ${r.table}, which only one connection can see`);
    if (r.db !== "" && r.db !== "main") throw new Refused(`it reads ${r.db}.${r.table}: only the main database is watched`);
    const obj = schemaObject(db, r.table);
    if (!obj) {
      if (PURE_TABLE_FUNCTIONS.has(lower)) {
        tableFunctions.add(lower);
        continue;
      }
      if (lower.startsWith("pragma_")) throw new Refused(`it reads ${r.table}, a PRAGMA whose result no commit tracks`);
      throw new Refused(`it reads ${r.table}, which is not a table sqlive can track`);
    }
    if (obj.type === "view") continue; // its tables are reported too, with the view in `via`
    if (lower === "sqlite_schema" || lower === "sqlite_master") continue; // DDL: the schema check re-runs everything
    if (lower.startsWith("sqlite_")) throw new Refused(`it reads ${r.table}, an internal table no trigger can watch`);
    if (/^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(obj.sql ?? "")) throw new Refused(`it reads the virtual table ${r.table}, whose changes no trigger sees`);
    if (r.via && schemaObject(db, r.via)?.type === "view") throughView = true;
    let t = tables.get(obj.name.toLowerCase());
    if (!t) tables.set(obj.name.toLowerCase(), (t = { name: obj.name, columns: new Set() }));
    // "" is a count of rows; ROWID and the INTEGER PRIMARY KEY are the rowid, whose changes always count.
    if (r.column && r.column.toLowerCase() !== "rowid") t.columns.add(r.column.toLowerCase());
  }
  return { stmt, tables, throughView, tableFunctions: tableFunctions.size };
}

export interface Shape {
  /** Nested loops over tables or table-valued functions. */
  loops: number;
  /** Why a changed row cannot be tested on its own, if it cannot. */
  notMonotone?: string;
}

/** The statement's shape, from its plan and bytecode. */
export function shape(db: DatabaseSync, body: string, params: Params | undefined): Shape {
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${body}`).all(...(bind(params) as [])) as { detail: string }[];
  let loops = 0;
  let notMonotone: string | undefined;
  for (const { detail } of plan) {
    if (/^SCAN CONSTANT ROW/.test(detail) || /^USE TEMP B-TREE FOR /.test(detail) || /^BLOOM FILTER ON /.test(detail)) continue;
    if (/^(SCAN|SEARCH) /.test(detail) && !/^SCAN \(/.test(detail)) {
      loops++;
      if (/\b(LEFT|RIGHT|FULL)-JOIN\b/.test(detail)) notMonotone ??= "it has an outer join";
      continue;
    }
    notMonotone ??= `its plan has "${detail}" (a subquery, compound or other step)`;
  }
  const ops = new Set((db.prepare(`EXPLAIN ${body}`).all(...(bind(params) as [])) as { opcode: string }[]).map((r) => r.opcode));
  if (["AggStep", "AggStep1", "AggFinal", "AggValue", "AggInverse"].some((o) => ops.has(o))) notMonotone ??= "it aggregates or has a window function";
  if (ops.has("OffsetLimit")) notMonotone ??= "it has an OFFSET";
  if (ops.has("NullRow")) notMonotone ??= "it has an outer join";
  if (/\bnatural\b/i.test(body)) notMonotone ??= "it has a NATURAL JOIN";
  return notMonotone ? { loops, notMonotone } : { loops };
}
