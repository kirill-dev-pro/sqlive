// What sqlive needs to know of a table: its columns (and the bit each has in a change's column mask),
// whether it has rowids, and the unique constraints a REPLACE can delete rows by.

import type { DatabaseSync } from "node:sqlite";
import { ident } from "./util.ts";

/** The highest bit a column has in a column mask; every column from it on shares it. */
export const LAST_BIT = 62;

export interface TableInfo {
  /** The name as the schema spells it. */
  name: string;
  /** CREATE TABLE text, from sqlite_schema. */
  sql: string;
  withoutRowid: boolean;
  /** Every column a statement can read (generated ones included), in declaration order. */
  columns: string[];
  /** Columns a row stores (not generated), whose values make the row. */
  stored: string[];
  /** Column name (lower case) to its bit in a change's column mask. */
  bits: Map<string, number>;
  /** Primary key columns of a WITHOUT ROWID table. */
  primaryKey: string[];
  /** Column lists of unique indexes and constraints (the rowid not included). */
  uniques: string[][];
  /** A unique index on an expression, whose conflicts a trigger cannot look up. */
  uniqueOnExpression: boolean;
  /** Key columns of each CREATE INDEX on columns only, as SQL ("room", "id" DESC). */
  indexes: string[];
  /** Everything above, as text: a change to it means the capture triggers must be made again. */
  signature: string;
}

export type SchemaObject = { type: string; name: string; sql: string | null };

/** The main schema's object of this name, matched as SQLite matches names (ignoring ASCII case). */
export function schemaObject(db: DatabaseSync, name: string): SchemaObject | undefined {
  return db.prepare("SELECT type, name, sql FROM main.sqlite_schema WHERE name = ? COLLATE NOCASE").get(name) as SchemaObject | undefined;
}

export function tempObjectExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM temp.sqlite_schema WHERE name = ? COLLATE NOCASE").get(name) !== undefined;
}

export function introspect(db: DatabaseSync, name: string): TableInfo {
  const obj = schemaObject(db, name);
  if (!obj || obj.type !== "table" || !obj.sql) throw new Error(`no table ${name}`);
  const list = db.prepare("SELECT wr FROM pragma_table_list(?) WHERE schema = 'main'").get(obj.name) as { wr: number } | undefined;
  const withoutRowid = list?.wr === 1;
  const cols = db.prepare("SELECT name, hidden, pk FROM pragma_table_xinfo(?, 'main') ORDER BY cid").all(obj.name) as {
    name: string;
    hidden: number;
    pk: number;
  }[];
  const columns: string[] = [];
  const stored: string[] = [];
  const bits = new Map<string, number>();
  for (const c of cols) {
    if (c.hidden === 1) continue; // a virtual table's hidden column
    bits.set(c.name.toLowerCase(), Math.min(columns.length, LAST_BIT));
    columns.push(c.name);
    if (c.hidden === 0) stored.push(c.name);
  }
  const primaryKey = cols
    .filter((c) => c.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => c.name);
  const uniques: string[][] = [];
  const indexes: string[] = [];
  let uniqueOnExpression = false;
  const indexList = db.prepare("SELECT name, \"unique\" AS u, origin FROM pragma_index_list(?, 'main')").all(obj.name) as { name: string; u: number; origin: string }[];
  for (const ix of indexList) {
    const keyCols = db.prepare("SELECT cid, name, coll, desc FROM pragma_index_xinfo(?, 'main') WHERE key = 1 ORDER BY seqno").all(ix.name) as {
      cid: number;
      name: string | null;
      coll: string;
      desc: number;
    }[];
    const onExpression = keyCols.some((k) => k.cid === -2);
    if (ix.u) {
      if (onExpression) uniqueOnExpression = true;
      else uniques.push(keyCols.filter((k) => k.cid >= 0).map((k) => k.name!));
    }
    if (ix.origin === "c" && !onExpression)
      indexes.push(keyCols.map((k) => `${ident(k.name!)} COLLATE ${ident(k.coll)}${k.desc ? " DESC" : ""}`).join(", "));
  }
  uniques.sort((a, b) => a.join(",").localeCompare(b.join(",")));
  const signature = JSON.stringify([obj.name, withoutRowid, cols, uniques, uniqueOnExpression]);
  return { name: obj.name, sql: obj.sql, withoutRowid, columns, stored, bits, primaryKey, uniques, uniqueOnExpression, indexes, signature };
}

/**
 * The column list and constraints of a CREATE TABLE statement, without its name, so that the same
 * table can be made again under another name with the same types, affinities and collations.
 */
export function tableBody(sql: string): string {
  const head = /^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/i.exec(sql);
  if (!head) throw new Error("not a CREATE TABLE statement");
  let i = head[0].length;
  const skipName = () => {
    const open = sql[i];
    const close = open === '"' ? '"' : open === "`" ? "`" : open === "[" ? "]" : open === "'" ? "'" : undefined;
    if (close) {
      i++;
      while (i < sql.length) {
        if (sql[i] === close) {
          if (close !== "]" && sql[i + 1] === close) i += 2;
          else {
            i++;
            return;
          }
        } else i++;
      }
    } else while (i < sql.length && !/[\s(.]/.test(sql[i]!)) i++;
  };
  skipName();
  if (sql[i] === ".") {
    i++;
    skipName();
  }
  return sql.slice(i);
}
