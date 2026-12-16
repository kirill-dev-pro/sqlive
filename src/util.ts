// Small helpers shared by the modules: identifier quoting, row signatures and key identities.

export type Row = Record<string, unknown>;

/** Parameters of a statement: positional values, or one object of named ones. */
export type Params = readonly unknown[] | Readonly<Record<string, unknown>>;

/** Quotes an SQL identifier. */
export const ident = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** Encodes one SQLite value so that two values encode alike only if they are the same value of the same type. */
function encode(v: unknown): string {
  if (v === null || v === undefined) return "n";
  switch (typeof v) {
    case "number":
      return Object.is(v, -0) ? "d-0" : `d${v}`;
    case "bigint":
      return `i${v}`;
    case "string":
      return `s${v.length}:${v}`;
  }
  if (v instanceof Uint8Array) return `b${Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("hex")}`;
  return `?${String(v)}`;
}

/**
 * A row's content as one string: rows of one statement have the same columns in the same order,
 * so two rows have the same signature only if every value is the same.
 */
export function signature(row: Row): string {
  let s = "";
  for (const k in row) s += encode(row[k]) + "\u001f";
  return s;
}

/** The identity of a key a caller's `key` function returned. */
export function keyIdentity(key: unknown): string {
  if (key === null || typeof key !== "object" || key instanceof Uint8Array) return encode(key);
  return `j${JSON.stringify(key, (_, v) => (typeof v === "bigint" ? `${v}n` : v instanceof Uint8Array ? encode(v) : v))}`;
}

/** The text a set of parameters is told apart by, for sharing one query between subscribers. */
export function paramsIdentity(params: Params | undefined): string {
  if (params === undefined) return "";
  if (Array.isArray(params)) return params.map(encode).join("\u001f");
  return Object.keys(params)
    .sort()
    .map((k) => `${k}=${encode((params as Record<string, unknown>)[k])}`)
    .join("\u001f");
}

/** Binds parameters the way node:sqlite takes them. */
export function bind(params: Params | undefined): unknown[] {
  if (params === undefined) return [];
  return Array.isArray(params) ? (params as unknown[]) : [params];
}

/** Strips trailing semicolons and whitespace, so that a statement can be wrapped as a subquery. */
export function statementBody(sql: string): string {
  return sql.trim().replace(/[;\s]+$/, "");
}
