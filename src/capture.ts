// Change capture. SQLite has no logical decoding, and its hooks see only their own connection, so
// sqlive records commits with triggers stored in the database: every writer runs them, the sqlite3
// shell and other processes included. Each watched table gets
//
//   AFTER INSERT/UPDATE/DELETE  one row in _sqlive_log per changed row: the rowids before and after,
//                               and for an UPDATE a mask of the columns whose values changed;
//                               an UPDATE or DELETE also keeps the row as it was in _sqlive_old_<id>.
//   BEFORE INSERT/UPDATE        a row (op 4) for each row an INSERT OR REPLACE or UPDATE OR REPLACE
//                               may delete through a unique constraint: SQLite deletes those without
//                               running delete triggers unless recursive_triggers is on.
//
// The triggers log only while some watcher is registered in _sqlive_watchers. Watchers keep their
// place in the log there, and the log is pruned up to the oldest one.

import type { DatabaseSync } from "node:sqlite";
import { ident } from "./util.ts";
import { type TableInfo, introspect } from "./schema.ts";

export const Op = {
  Insert: 1,
  Update: 2,
  Delete: 3,
  /** A row a REPLACE may have deleted through a unique constraint. */
  Displaced: 4,
} as const;

export const oldTable = (id: number) => `_sqlive_old_${id}`;
const triggerName = (id: number, kind: string) => `_sqlive_${id}_${kind}`;
const TRIGGER_KINDS = ["ai", "au", "ad", "bi", "bu"] as const;

const INTERNAL = `
CREATE TABLE IF NOT EXISTS main._sqlive_log(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  tbl INTEGER NOT NULL,
  op INTEGER NOT NULL,
  old_rid INTEGER,
  new_rid INTEGER,
  mask INTEGER
);
CREATE TABLE IF NOT EXISTS main._sqlive_watchers(id TEXT PRIMARY KEY, seq INTEGER NOT NULL, beat INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS main._sqlive_tables(tbl TEXT PRIMARY KEY COLLATE NOCASE, id INTEGER NOT NULL UNIQUE, sig TEXT NOT NULL);
`;

/** Runs `fn` in a write transaction that takes the write lock at once. */
export function immediate<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw e;
  }
}

export function ensureInternal(db: DatabaseSync): void {
  const have = db.prepare("SELECT count(*) AS n FROM main.sqlite_schema WHERE name IN ('_sqlive_log', '_sqlive_watchers', '_sqlive_tables')").get() as {
    n: number;
  };
  if (have.n < 3) immediate(db, () => db.exec(INTERNAL));
}

function triggersSql(t: TableInfo, id: number): string[] {
  const T = ident(t.name);
  const log = "_sqlive_log";
  const old = ident(oldTable(id));
  const watching = "EXISTS (SELECT 1 FROM _sqlive_watchers)";
  const rid = (side: "OLD" | "NEW") => (t.withoutRowid ? "NULL" : `${side}.rowid`);
  const mask =
    t.columns
      .map((c, i) => {
        const o = `OLD.${ident(c)}`;
        const n = `NEW.${ident(c)}`;
        // BINARY, so that a change NOCASE would call equal is still a change; typeof, so is 1 → 1.0.
        return `((typeof(${o}) IS NOT typeof(${n}) OR ${o} IS NOT ${n} COLLATE BINARY) << ${Math.min(i, 62)})`;
      })
      .join(" | ") || "0";
  const keep = t.withoutRowid
    ? ""
    : `INSERT INTO ${old}(seq${t.stored.map((c) => `, ${ident(c)}`).join("")}) VALUES (last_insert_rowid()${t.stored.map((c) => `, OLD.${ident(c)}`).join("")});`;

  // Rows that the new row's values would collide with, which a REPLACE deletes.
  const collides = (side: string) => {
    const terms = t.uniques.map((cols) => `(${cols.map(ident).join(", ")}) = (${cols.map((c) => `${side}.${ident(c)}`).join(", ")})`);
    if (!t.withoutRowid) terms.unshift(`rowid = ${side}.rowid`);
    return terms.length ? `(${terms.join(" OR ")})` : "0";
  };
  const notSelf = t.withoutRowid
    ? `NOT ((${t.primaryKey.map(ident).join(", ")}) IS (${t.primaryKey.map((c) => `OLD.${ident(c)}`).join(", ")}))`
    : "rowid IS NOT OLD.rowid";
  const displacedRid = t.withoutRowid ? "NULL" : "rowid";

  return [
    `CREATE TRIGGER main.${ident(triggerName(id, "ai"))} AFTER INSERT ON ${T} WHEN ${watching} BEGIN
       INSERT INTO ${log}(tbl, op, new_rid) VALUES (${id}, ${Op.Insert}, ${rid("NEW")});
     END`,
    `CREATE TRIGGER main.${ident(triggerName(id, "au"))} AFTER UPDATE ON ${T} WHEN ${watching} AND ((${mask}) != 0 OR ${rid("OLD")} IS NOT ${rid("NEW")}) BEGIN
       INSERT INTO ${log}(tbl, op, old_rid, new_rid, mask) VALUES (${id}, ${Op.Update}, ${rid("OLD")}, ${rid("NEW")}, ${mask});
       ${keep}
     END`,
    `CREATE TRIGGER main.${ident(triggerName(id, "ad"))} AFTER DELETE ON ${T} WHEN ${watching} BEGIN
       INSERT INTO ${log}(tbl, op, old_rid) VALUES (${id}, ${Op.Delete}, ${rid("OLD")});
       ${keep}
     END`,
    `CREATE TRIGGER main.${ident(triggerName(id, "bi"))} BEFORE INSERT ON ${T} WHEN ${watching} BEGIN
       INSERT INTO ${log}(tbl, op, old_rid) SELECT ${id}, ${Op.Displaced}, ${displacedRid} FROM ${T} WHERE ${collides("NEW")};
     END`,
    `CREATE TRIGGER main.${ident(triggerName(id, "bu"))} BEFORE UPDATE ON ${T} WHEN ${watching} BEGIN
       INSERT INTO ${log}(tbl, op, old_rid) SELECT ${id}, ${Op.Displaced}, ${displacedRid} FROM ${T} WHERE ${collides("NEW")} AND ${notSelf};
     END`,
  ];
}

function dropCapture(db: DatabaseSync, id: number): void {
  for (const k of TRIGGER_KINDS) db.exec(`DROP TRIGGER IF EXISTS main.${ident(triggerName(id, k))}`);
  db.exec(`DROP TABLE IF EXISTS main.${ident(oldTable(id))}`);
}

/**
 * Makes sure the table's changes are captured by triggers that match its current columns, and
 * returns the table's id in the log. Idempotent, and safe against other processes doing the same.
 */
export function ensureCapture(db: DatabaseSync, table: string): { id: number; info: TableInfo } {
  return immediate(db, () => {
    const info = introspect(db, table);
    const row = db.prepare("SELECT id, sig FROM _sqlive_tables WHERE tbl = ?").get(info.name) as { id: number; sig: string } | undefined;
    if (row && row.sig === info.signature) {
      const names = TRIGGER_KINDS.map((k) => triggerName(row.id, k));
      const n = db.prepare(`SELECT count(*) AS n FROM main.sqlite_schema WHERE type = 'trigger' AND name IN (${names.map(() => "?").join(",")})`).get(...names) as {
        n: number;
      };
      if (n.n === names.length) return { id: row.id, info };
    }
    let id: number;
    if (row) {
      id = row.id;
      dropCapture(db, id);
      db.prepare("UPDATE _sqlive_tables SET sig = ? WHERE id = ?").run(info.signature, id);
    } else {
      id = (db.prepare("SELECT coalesce(max(id), 0) + 1 AS id FROM _sqlive_tables").get() as { id: number }).id;
      db.prepare("INSERT INTO _sqlive_tables(tbl, id, sig) VALUES (?, ?, ?)").run(info.name, id, info.signature);
    }
    if (!info.withoutRowid) db.exec(`CREATE TABLE main.${ident(oldTable(id))}(seq INTEGER PRIMARY KEY${info.stored.map((c) => `, ${ident(c)}`).join("")})`);
    for (const sql of triggersSql(info, id)) db.exec(sql);
    return { id, info };
  });
}

/** Registers a watcher at the end of the log, and returns the log's end. */
export function register(db: DatabaseSync, watcher: string): number {
  return immediate(db, () => {
    const end = (db.prepare("SELECT coalesce(max(seq), 0) AS s FROM _sqlive_log").get() as { s: number }).s;
    db.prepare("INSERT OR REPLACE INTO _sqlive_watchers(id, seq, beat) VALUES (?, ?, ?)").run(watcher, end, Date.now());
    return end;
  });
}

export function unregister(db: DatabaseSync, watcher: string): void {
  immediate(db, () => db.prepare("DELETE FROM _sqlive_watchers WHERE id = ?").run(watcher));
}

/**
 * Records how far this watcher has read, drops watchers silent for longer than `staleMs`, and prunes
 * the log every watcher has read. Returns false if this watcher had been dropped.
 */
export function heartbeat(db: DatabaseSync, watcher: string, seq: number, staleMs: number): boolean {
  return immediate(db, () => {
    const now = Date.now();
    const kept = db.prepare("UPDATE _sqlive_watchers SET seq = ?, beat = ? WHERE id = ?").run(seq, now, watcher).changes > 0;
    if (!kept) db.prepare("INSERT INTO _sqlive_watchers(id, seq, beat) VALUES (?, ?, ?)").run(watcher, seq, now);
    db.prepare("DELETE FROM _sqlive_watchers WHERE beat < ?").run(now - staleMs);
    const min = (db.prepare("SELECT min(seq) AS s FROM _sqlive_watchers").get() as { s: number | null }).s;
    if (min !== null) {
      db.prepare("DELETE FROM _sqlive_log WHERE seq <= ?").run(min);
      const ids = db.prepare("SELECT id FROM _sqlive_tables").all() as { id: number }[];
      for (const { id } of ids) {
        const exists = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name = ?").get(oldTable(id));
        if (exists) db.prepare(`DELETE FROM main.${ident(oldTable(id))} WHERE seq <= ?`).run(min);
      }
    }
    return kept;
  });
}

/** Removes every trigger and table sqlive made in this database. */
export function uninstall(db: DatabaseSync): void {
  immediate(db, () => {
    const objs = db.prepare("SELECT type, name FROM main.sqlite_schema WHERE name LIKE '\\_sqlive\\_%' ESCAPE '\\' ORDER BY type = 'table'").all() as {
      type: string;
      name: string;
    }[];
    for (const o of objs) db.exec(`DROP ${o.type === "trigger" ? "TRIGGER" : "TABLE"} IF EXISTS main.${ident(o.name)}`);
  });
}
