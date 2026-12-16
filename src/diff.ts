// What changed between two results, as Firestore-shaped events applied in order: each index is into
// the list as the events before it left it. Rows are matched by identity (a caller's key, or else the
// row's whole content); identities that repeat are matched by occurrence, the first old one with the
// first new one. Rows that keep their relative order (one longest run of them) never move; every
// other matched row moves once, so a result reordered by one row costs one event.

export type Change =
  | { kind: "removed"; oldRow: number; oldIndex: number }
  | { kind: "added"; newRow: number; newIndex: number }
  | { kind: "changed"; oldRow: number; newRow: number; oldIndex: number; newIndex: number };

/** Which positions of `seq` (distinct numbers) form one longest rising run. */
function longestRising(seq: readonly number[]): boolean[] {
  const tails: number[] = [];
  const prev = new Int32Array(seq.length).fill(-1);
  for (let i = 0; i < seq.length; i++) {
    const v = seq[i]!;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (seq[tails[mid]!]! < v) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1]!;
    tails[lo] = i;
  }
  const keep = new Array<boolean>(seq.length).fill(false);
  for (let i = tails.length ? tails[tails.length - 1]! : -1; i >= 0; i = prev[i]!) keep[i] = true;
  return keep;
}

/** Counts present slots before a slot, and marks slots present or absent. */
class Fenwick {
  readonly #tree: Int32Array;
  constructor(size: number) {
    this.#tree = new Int32Array(size + 1);
  }
  add(slot: number, delta: number): void {
    for (let i = slot + 1; i < this.#tree.length; i += i & -i) this.#tree[i]! += delta;
  }
  /** How many present slots come before `slot`. */
  before(slot: number): number {
    let s = 0;
    for (let i = slot; i > 0; i -= i & -i) s += this.#tree[i]!;
    return s;
  }
}

/**
 * The events that turn the old list into the new one. `oldIds`/`newIds` are the rows' identities,
 * `oldSigs`/`newSigs` their contents: a matched row whose content differs is `changed` in place.
 */
export function diff(
  oldIds: readonly string[],
  newIds: readonly string[],
  oldSigs: readonly string[],
  newSigs: readonly string[],
): Change[] {
  const n = oldIds.length;
  const m = newIds.length;
  // Match identities by occurrence.
  const queues = new Map<string, { at: number; list: number[] }>();
  for (let i = 0; i < n; i++) {
    const q = queues.get(oldIds[i]!);
    if (q) q.list.push(i);
    else queues.set(oldIds[i]!, { at: 0, list: [i] });
  }
  const oldOf = new Int32Array(m).fill(-1);
  const newOf = new Int32Array(n).fill(-1);
  for (let j = 0; j < m; j++) {
    const q = queues.get(newIds[j]!);
    if (q && q.at < q.list.length) {
      const i = q.list[q.at++]!;
      oldOf[j] = i;
      newOf[i] = j;
    }
  }

  const changes: Change[] = [];
  // Removals first, from the end, so that each index is still the old one.
  for (let i = n - 1; i >= 0; i--) if (newOf[i] === -1) changes.push({ kind: "removed", oldRow: i, oldIndex: i });

  // Matched rows in new order; the longest run whose old positions rise stays put.
  const matchedJ: number[] = [];
  const matchedOld: number[] = [];
  for (let j = 0; j < m; j++)
    if (oldOf[j]! >= 0) {
      matchedJ.push(j);
      matchedOld.push(oldOf[j]!);
    }
  const rising = longestRising(matchedOld);
  const stays = new Uint8Array(m);
  for (let k = 0; k < matchedJ.length; k++) if (rising[k]) stays[matchedJ[k]!] = 1;

  // Fast path: nothing added, removed or moved, so only contents can differ.
  if (changes.length === 0 && matchedJ.length === m && rising.every(Boolean)) {
    for (let j = 0; j < m; j++)
      if (oldSigs[oldOf[j]!] !== newSigs[j]) changes.push({ kind: "changed", oldRow: oldOf[j]!, newRow: j, oldIndex: j, newIndex: j });
    return changes;
  }

  // Lay out every slot a row can occupy. Between two rows that stay (a gap), rows placed by this
  // diff go right after the first, ahead of rows still waiting to move out of that gap:
  //   [stay k] [placed in gap k, new order] [waiting in gap k, old order] [stay k+1] ...
  // Gap -1 is before the first row that stays.
  const stayOld: number[] = []; // old row of each staying row, in order (old order = new order for them)
  const stayIndexOfJ = new Int32Array(m).fill(-1);
  for (let j = 0; j < m; j++)
    if (stays[j]) {
      stayIndexOfJ[j] = stayOld.length;
      stayOld.push(oldOf[j]!);
    }
  const gaps = stayOld.length + 1; // gap g holds index g - 1 (gap 0 is "before the first")
  const placedCount = new Int32Array(gaps);
  const waitingCount = new Int32Array(gaps);
  const gapOfJ = new Int32Array(m);
  let g = 0;
  for (let j = 0; j < m; j++) {
    if (stays[j]) g = stayIndexOfJ[j]! + 1;
    else {
      gapOfJ[j] = g;
      placedCount[g]!++;
    }
  }
  // The gap a waiting (moving) old row sits in: after the last staying row before it in old order.
  const gapOfOld = new Int32Array(n);
  {
    let s = 0;
    const staysOld = new Uint8Array(n);
    for (const i of stayOld) staysOld[i] = 1;
    for (let i = 0; i < n; i++) {
      if (staysOld[i]) s++;
      else if (newOf[i]! >= 0) {
        gapOfOld[i] = s;
        waitingCount[s]!++;
      }
    }
  }
  const base = new Int32Array(gaps);
  let total = 0;
  for (let k = 0; k < gaps; k++) {
    base[k] = total;
    total += (k > 0 ? 1 : 0) + placedCount[k]! + waitingCount[k]!;
  }
  const staySlot = (s: number) => base[s + 1]!; // staying row s opens gap s + 1
  const placedRank = new Int32Array(gaps);
  const waitingRank = new Int32Array(gaps);
  const placedSlotOfJ = new Int32Array(m);
  for (let j = 0; j < m; j++)
    if (!stays[j]) {
      const k = gapOfJ[j]!;
      placedSlotOfJ[j] = base[k]! + (k > 0 ? 1 : 0) + placedRank[k]!++;
    }
  const waitingSlotOfOld = new Int32Array(n);
  for (let i = 0; i < n; i++)
    if (newOf[i]! >= 0 && !stays[newOf[i]!]) {
      const k = gapOfOld[i]!;
      waitingSlotOfOld[i] = base[k]! + (k > 0 ? 1 : 0) + placedCount[k]! + waitingRank[k]!++;
    }

  const present = new Fenwick(total);
  for (let s = 0; s < stayOld.length; s++) present.add(staySlot(s), 1);
  for (let i = 0; i < n; i++) if (newOf[i]! >= 0 && !stays[newOf[i]!]) present.add(waitingSlotOfOld[i]!, 1);

  for (let j = 0; j < m; j++) {
    const i = oldOf[j]!;
    if (stays[j]) {
      if (oldSigs[i] !== newSigs[j]) {
        const at = present.before(staySlot(stayIndexOfJ[j]!));
        changes.push({ kind: "changed", oldRow: i, newRow: j, oldIndex: at, newIndex: at });
      }
    } else if (i < 0) {
      const slot = placedSlotOfJ[j]!;
      const at = present.before(slot);
      present.add(slot, 1);
      changes.push({ kind: "added", newRow: j, newIndex: at });
    } else {
      const from = waitingSlotOfOld[i]!;
      const oldIndex = present.before(from);
      present.add(from, -1);
      const slot = placedSlotOfJ[j]!;
      const newIndex = present.before(slot);
      present.add(slot, 1);
      changes.push({ kind: "changed", oldRow: i, newRow: j, oldIndex, newIndex });
    }
  }
  return changes;
}
