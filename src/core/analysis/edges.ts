/**
 * Unique undirected edges of a triangle mesh, found with a compressed adjacency list keyed by the lower vertex of
 * each edge: no hashing and no 64-bit keys, about 12 bytes per triangle plus 8 per vertex while building.
 */
export interface EdgeList {
  /** vertex pairs (a < b); usable directly as a LineSegments index */
  pairs: Uint32Array<ArrayBuffer>;
  /** triangle sides on each edge (1 = open border, 2 = manifold, more = non-manifold), capped at 255 */
  uses: Uint8Array<ArrayBuffer> | null;
  count: number;
}

/** Sorts other[s..e) ascending; adjacency runs are short (about 6), so insertion sort except for big fans. */
function sortRun(other: Uint32Array, s: number, e: number): void {
  if (e - s > 32) {
    other.subarray(s, e).sort();
    return;
  }
  for (let i = s + 1; i < e; i++) {
    const v = other[i];
    let j = i - 1;
    while (j >= s && other[j] > v) {
      other[j + 1] = other[j];
      j--;
    }
    other[j + 1] = v;
  }
}

export function uniqueEdges(index: ArrayLike<number>, vertexCount: number, withUses = false): EdgeList {
  const end = index.length - (index.length % 3);
  const start = new Uint32Array(vertexCount + 1);
  for (let t = 0; t < end; t += 3) {
    const a = index[t];
    const b = index[t + 1];
    const c = index[t + 2];
    if (a !== b) start[(a < b ? a : b) + 1]++;
    if (b !== c) start[(b < c ? b : c) + 1]++;
    if (c !== a) start[(c < a ? c : a) + 1]++;
  }
  for (let v = 0; v < vertexCount; v++) start[v + 1] += start[v];
  const other = new Uint32Array(start[vertexCount]);
  {
    const fill = start.slice(0, vertexCount);
    const put = (p: number, q: number) => {
      if (p < q) other[fill[p]++] = q;
      else if (q < p) other[fill[q]++] = p;
    };
    for (let t = 0; t < end; t += 3) {
      const a = index[t];
      const b = index[t + 1];
      const c = index[t + 2];
      put(a, b);
      put(b, c);
      put(c, a);
    }
  }
  let count = 0;
  for (let v = 0; v < vertexCount; v++) {
    const s = start[v];
    const e = start[v + 1];
    if (e - s > 1) sortRun(other, s, e);
    for (let i = s; i < e; i++) if (i === s || other[i] !== other[i - 1]) count++;
  }
  const pairs = new Uint32Array(count * 2);
  const uses = withUses ? new Uint8Array(count) : null;
  let k = -1;
  for (let v = 0; v < vertexCount; v++) {
    const s = start[v];
    const e = start[v + 1];
    for (let i = s; i < e; i++) {
      if (i === s || other[i] !== other[i - 1]) {
        k++;
        pairs[k * 2] = v;
        pairs[k * 2 + 1] = other[i];
        if (uses) uses[k] = 1;
      } else if (uses && uses[k] < 255) uses[k]++;
    }
  }
  return { pairs, uses, count };
}
