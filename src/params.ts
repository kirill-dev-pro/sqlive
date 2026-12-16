// Turning a statement's parameters into columns, so that one statement can test the changed rows
// for every subscription to it at once: each subscription's parameters become a row of a CTE, and
// the statement runs as a subquery correlated to that row. A parameter and a column of a CTE made
// by json_extract() are alike to SQLite: neither has an affinity or a collation. Numbers are encoded
// so that json_extract() gives back what node:sqlite binds (JS numbers as REAL, bigints as INTEGER).

import type { Params } from "./util.ts";

/** One distinct parameter of a statement: positional by index, or named by its token (":room"). */
export type Slot = { index: number } | { token: string };

export interface Rewritten {
  /** The statement, with each parameter replaced by `"_sqlive_p"."pN"`. */
  sql: string;
  slots: Slot[];
}

const IDENT_CHAR = /[A-Za-z0-9_$\u0080-￿]/;

/** Replaces parameters outside literals, quoted names and comments. Null if a parameter's form is not understood. */
export function rewriteParameters(sql: string): Rewritten | null {
  const slots: Slot[] = [];
  const slotOf = new Map<string, number>();
  let maxIndex = 0;
  let out = "";
  let i = 0;
  const n = sql.length;
  const column = (key: string, slot: Slot) => {
    let s = slotOf.get(key);
    if (s === undefined) {
      s = slots.length;
      slots.push(slot);
      slotOf.set(key, s);
    }
    return `"_sqlive_p"."p${s + 1}"`;
  };
  while (i < n) {
    const c = sql[i]!;
    if (c === "'" || c === '"' || c === "`") {
      let j = i + 1;
      for (;;) {
        if (j >= n) return null;
        if (sql[j] === c) {
          if (sql[j + 1] === c) j += 2;
          else break;
        } else j++;
      }
      out += sql.slice(i, j + 1);
      i = j + 1;
    } else if (c === "[") {
      const j = sql.indexOf("]", i + 1);
      if (j < 0) return null;
      out += sql.slice(i, j + 1);
      i = j + 1;
    } else if (c === "-" && sql[i + 1] === "-") {
      const j = sql.indexOf("\n", i);
      const end = j < 0 ? n : j;
      out += sql.slice(i, end);
      i = end;
    } else if (c === "/" && sql[i + 1] === "*") {
      const j = sql.indexOf("*/", i + 2);
      const end = j < 0 ? n : j + 2;
      out += sql.slice(i, end);
      i = end;
    } else if (c === "?") {
      let j = i + 1;
      while (j < n && /[0-9]/.test(sql[j]!)) j++;
      const index = j > i + 1 ? Number(sql.slice(i + 1, j)) : maxIndex + 1;
      maxIndex = Math.max(maxIndex, index);
      out += column(`?${index}`, { index });
      i = j;
    } else if ((c === ":" || c === "@" || c === "$") && (i === 0 || !IDENT_CHAR.test(sql[i - 1]!)) && i + 1 < n && IDENT_CHAR.test(sql[i + 1]!)) {
      let j = i + 1;
      while (j < n && IDENT_CHAR.test(sql[j]!)) j++;
      if (sql[j] === ":" || sql[j] === "(") return null; // Tcl-style $a::b or $a(b)
      const token = sql.slice(i, j);
      if (!slotOf.has(token)) maxIndex++;
      out += column(token, { token });
      i = j;
    } else if (IDENT_CHAR.test(c)) {
      // A whole word, so that `$` or `:` inside a name is not read as a parameter.
      let j = i + 1;
      while (j < n && IDENT_CHAR.test(sql[j]!)) j++;
      out += sql.slice(i, j);
      i = j;
    } else {
      out += c;
      i++;
    }
  }
  return { sql: out, slots };
}

/** A value as JSON that json_extract() turns back into what node:sqlite would bind. Null if there is none. */
function encodeValue(v: unknown): string | null {
  if (v === null || v === undefined) return "null";
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return null;
    if (Object.is(v, -0)) return "0.0";
    const s = JSON.stringify(v);
    return /[.eE]/.test(s) ? s : `${s}.0`; // a REAL, as node:sqlite binds every number
  }
  return null; // blobs, booleans: test those subscriptions one by one
}

/** One subscription's parameters as the JSON values of the slots, or null if they cannot be encoded. */
export function encodeParameters(slots: readonly Slot[], params: Params | undefined): string | null {
  const isArray = Array.isArray(params);
  const parts: string[] = [];
  for (const slot of slots) {
    let v: unknown;
    if ("index" in slot) {
      if (params !== undefined && !isArray) return null; // anonymous parameters with named binding
      v = params === undefined ? undefined : (params as readonly unknown[])[slot.index - 1];
    } else {
      if (params === undefined || isArray) return null; // node binds an array to anonymous parameters only
      const named = params as Readonly<Record<string, unknown>>;
      const bare = slot.token.slice(1);
      v = slot.token in named ? named[slot.token] : named[bare];
    }
    const e = encodeValue(v);
    if (e === null) return null;
    parts.push(e);
  }
  return parts.join(",");
}
