import { test } from "node:test";
import assert from "node:assert/strict";
import { diff } from "../src/diff.ts";

/** Applies events in order, checking each index against the list as it stands. */
function apply(old: string[], next: string[], keyOf: (s: string) => string) {
  const list = [...old];
  const changes = diff(old.map(keyOf), next.map(keyOf), old, next);
  for (const c of changes) {
    if (c.kind === "removed") {
      assert.equal(list[c.oldIndex], old[c.oldRow], "removed index points at the row");
      list.splice(c.oldIndex, 1);
    } else if (c.kind === "added") {
      list.splice(c.newIndex, 0, next[c.newRow]!);
    } else {
      assert.equal(keyOf(list[c.oldIndex]!), keyOf(old[c.oldRow]!), "changed oldIndex points at the row");
      list.splice(c.oldIndex, 1);
      list.splice(c.newIndex, 0, next[c.newRow]!);
    }
  }
  assert.deepEqual(list, next);
  return changes;
}

function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

test("events turn the old list into the new one (content identity, repeats)", () => {
  const r = rng(7);
  for (let round = 0; round < 3000; round++) {
    const n = Math.floor(r() * 12);
    const old = Array.from({ length: n }, () => String.fromCharCode(97 + Math.floor(r() * 5)));
    const next = [...old];
    const edits = Math.floor(r() * 6);
    for (let e = 0; e < edits; e++) {
      const k = r();
      if (k < 0.3 && next.length) next.splice(Math.floor(r() * next.length), 1);
      else if (k < 0.6) next.splice(Math.floor(r() * (next.length + 1)), 0, String.fromCharCode(97 + Math.floor(r() * 5)));
      else if (next.length > 1) {
        const [x] = next.splice(Math.floor(r() * next.length), 1);
        next.splice(Math.floor(r() * (next.length + 1)), 0, x!);
      }
    }
    apply(old, next, (s) => s);
  }
});

test("events turn the old list into the new one (keyed rows whose values change)", () => {
  const r = rng(11);
  for (let round = 0; round < 3000; round++) {
    const n = Math.floor(r() * 10);
    const old = Array.from({ length: n }, (_, i) => `k${i}:${Math.floor(r() * 3)}`);
    let next = old.filter(() => r() > 0.2).map((s) => (r() < 0.3 ? `${s.split(":")[0]}:${Math.floor(r() * 3) + 5}` : s));
    if (r() < 0.5) next = next.sort(() => r() - 0.5);
    if (r() < 0.5) next.splice(Math.floor(r() * (next.length + 1)), 0, `k${100 + round}:0`);
    apply(old, next, (s) => s.split(":")[0]!);
  }
});

test("a row moved across the list is one event", () => {
  const changes = apply(["a", "b", "c", "d"], ["b", "c", "d", "a"], (s) => s);
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0], { kind: "changed", oldRow: 0, newRow: 3, oldIndex: 0, newIndex: 3 });
});

test("a row changed in place is one changed event at its index", () => {
  const changes = apply(["a:1", "b:1", "c:1"], ["a:1", "b:2", "c:1"], (s) => s[0]!);
  assert.deepEqual(changes, [{ kind: "changed", oldRow: 1, newRow: 1, oldIndex: 1, newIndex: 1 }]);
});
