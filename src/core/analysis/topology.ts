/**
 * Mesh check: open borders (holes), non-manifold edges, faces wound against their neighbours, degenerate and
 * duplicate triangles, and the connected pieces. Vertices are welded first (split meshes: by control point), so
 * normal and UV seams do not count as borders.
 */

type Vec3 = [number, number, number];

export interface Hole {
  /** border edges around it */
  edges: number;
  /** perimeter, file units */
  length: number;
  min: Vec3;
  max: Vec3;
}

export interface Piece {
  triangles: number;
  /** file units² and file units³ (the volume means something only for a closed piece) */
  area: number;
  volume: number;
  /** edges of this piece on one triangle only, and on more than two */
  borderEdges: number;
  nonManifoldEdges: number;
  min: Vec3;
  max: Vec3;
}

export interface TopologyReport {
  triangles: number;
  /** distinct (welded) vertices used by the triangles */
  vertices: number;
  edges: number;
  /** edges on one triangle only: the rims of holes */
  borderEdges: number;
  /** edges on more than two triangles */
  nonManifoldEdges: number;
  /** edges between two triangles that run along it the same way: one of the two is wound (and faces) the other way */
  flippedEdges: number;
  /**
   * edges whose triangles do not run along it as often one way as the other (border, flipped and odd non-manifold
   * edges): with none, the surface encloses a definite volume, even where sheets touch along an edge
   */
  unbalancedEdges: number;
  /** triangles with a repeated corner or without area */
  degenerate: number;
  /** triangles with the same three corners as another one */
  duplicates: number;
  holeCount: number;
  /** largest first, at most LIST_MAX */
  holes: Hole[];
  pieceCount: number;
  /** largest first, at most LIST_MAX */
  pieces: Piece[];
  /** file units² / file units³ of everything (the volume only means something when closed) */
  area: number;
  volume: number;
  /** no unbalanced edge: watertight, the volume is exact */
  closed: boolean;
  /** every edge on at most two triangles */
  manifold: boolean;
  /** vertex pairs (vertices of the mesh as given) of the problem edges, to draw them */
  borderLines: Uint32Array<ArrayBuffer>;
  nonManifoldLines: Uint32Array<ArrayBuffer>;
  flippedLines: Uint32Array<ArrayBuffer>;
}

/** holes and pieces listed in a report (all are counted) */
export const LIST_MAX = 500;
/** problem edges drawn per kind */
const LINES_MAX = 2_000_000;

/** A growable Uint32Array. */
class U32List {
  a: Uint32Array<ArrayBuffer>;
  n = 0;
  constructor(capacity = 1024) {
    this.a = new Uint32Array(capacity);
  }
  push2(x: number, y: number): void {
    if (this.n + 2 > this.a.length) {
      const b = new Uint32Array(this.a.length * 2);
      b.set(this.a);
      this.a = b;
    }
    this.a[this.n++] = x;
    this.a[this.n++] = y;
  }
  done(): Uint32Array<ArrayBuffer> {
    return this.a.slice(0, this.n);
  }
}

/** Triangle corners as welded vertex ids, and how many ids there are. */
export function weldedIndex(index: Uint32Array, weld: Uint32Array | null, vertexCount: number): { tri: Uint32Array; n: number } {
  if (!weld) return { tri: index, n: vertexCount };
  let n = 0;
  for (let i = 0; i < weld.length; i++) if (weld[i] >= n) n = weld[i] + 1;
  const tri = new Uint32Array(index.length);
  for (let i = 0; i < index.length; i++) tri[i] = weld[index[i]];
  return { tri, n };
}

export interface PieceLabels {
  /** piece of every triangle, numbered by first appearance */
  of: Uint32Array;
  count: number;
  /** triangles per piece */
  sizes: Uint32Array;
}

/** Connected pieces (triangles sharing a vertex are connected), by union-find with path halving. */
export function labelPieces(tri: Uint32Array, n: number): PieceLabels {
  const parent = new Uint32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (x: number): number => {
    while (parent[x] !== x) {
      const g = parent[parent[x]];
      parent[x] = g;
      x = g;
    }
    return x;
  };
  const union = (x: number, y: number) => {
    x = find(x);
    y = find(y);
    if (x < y) parent[y] = x;
    else if (y < x) parent[x] = y;
  };
  const T = Math.floor(tri.length / 3);
  for (let t = 0; t < T; t++) {
    const a = tri[3 * t];
    union(a, tri[3 * t + 1]);
    union(a, tri[3 * t + 2]);
  }
  // roots become piece numbers (parent[] is reused: a root's entry is no longer needed once labelled)
  const label = new Int32Array(n).fill(-1);
  const of = new Uint32Array(T);
  let count = 0;
  const sizes: number[] = [];
  for (let t = 0; t < T; t++) {
    const r = find(tri[3 * t]);
    let c = label[r];
    if (c < 0) {
      c = label[r] = count++;
      sizes.push(0);
    }
    of[t] = c;
    sizes[c]++;
  }
  return { of, count, sizes: Uint32Array.from(sizes) };
}

function growBox(box: Float64Array, o: number, x: number, y: number, z: number): void {
  if (x < box[o]) box[o] = x;
  if (y < box[o + 1]) box[o + 1] = y;
  if (z < box[o + 2]) box[o + 2] = z;
  if (x > box[o + 3]) box[o + 3] = x;
  if (y > box[o + 4]) box[o + 4] = y;
  if (z > box[o + 5]) box[o + 5] = z;
}

/** degenerateTriangles flags: a corner used twice (no proper edges), or three distinct corners on a line */
export const REPEATED = 1;
export const FLAT = 2;

/** Degenerate triangles (REPEATED or FLAT; 0 = fine). `tri`: the welded corners (see weldedIndex). */
export function degenerateTriangles(P: Float32Array, index: Uint32Array, tri: Uint32Array): Uint8Array {
  const T = Math.floor(tri.length / 3);
  let bx0 = Infinity,
    by0 = Infinity,
    bz0 = Infinity,
    bx1 = -Infinity,
    by1 = -Infinity,
    bz1 = -Infinity;
  for (let i = 0; i < P.length; i += 3) {
    const x = P[i],
      y = P[i + 1],
      z = P[i + 2];
    if (x < bx0) bx0 = x;
    if (x > bx1) bx1 = x;
    if (y < by0) by0 = y;
    if (y > by1) by1 = y;
    if (z < bz0) bz0 = z;
    if (z > bz1) bz1 = z;
  }
  const diag2 = P.length ? (bx1 - bx0) ** 2 + (by1 - by0) ** 2 + (bz1 - bz0) ** 2 : 0;
  // twice the area below this is no area at all (float32 positions)
  const tiny = 1e-12 * diag2;
  const out = new Uint8Array(T);
  for (let t = 0; t < T; t++) {
    const a = tri[3 * t],
      b = tri[3 * t + 1],
      c = tri[3 * t + 2];
    if (a === b || b === c || c === a) {
      out[t] = REPEATED;
      continue;
    }
    const i = index[3 * t] * 3,
      j = index[3 * t + 1] * 3,
      k = index[3 * t + 2] * 3;
    const ux = P[j] - P[i],
      uy = P[j + 1] - P[i + 1],
      uz = P[j + 2] - P[i + 2];
    const vx = P[k] - P[i],
      vy = P[k + 1] - P[i + 1],
      vz = P[k + 2] - P[i + 2];
    const cx = uy * vz - uz * vy,
      cy = uz * vx - ux * vz,
      cz = ux * vy - uy * vx;
    if (cx * cx + cy * cy + cz * cz <= tiny * tiny) out[t] = FLAT;
  }
  return out;
}

export interface Duplicates {
  /** triangles with the same three (welded) corners as an earlier one, ascending */
  later: Uint32Array;
  /** the earliest triangle with those corners, for each */
  first: Uint32Array;
}

/**
 * Triangles with the same three (welded) corners as an earlier triangle, in any order and either winding.
 * Triangles flagged REPEATED in `skip` are left out.
 */
export function duplicateTriangles(tri: Uint32Array, n: number, skip: Uint8Array | null = null): Duplicates {
  const T = Math.floor(tri.length / 3);
  const start = new Uint32Array(n + 1);
  for (let t = 0; t < T; t++) {
    if (skip && skip[t] === REPEATED) continue;
    const a = tri[3 * t],
      b = tri[3 * t + 1],
      c = tri[3 * t + 2];
    start[Math.min(a, b, c) + 1]++;
  }
  for (let v = 0; v < n; v++) start[v + 1] += start[v];
  // per lowest corner: the other two as one exact float64 key (n² < 2^53 below 94 million vertices), and the triangle
  const keys = new Float64Array(start[n]);
  const ids = new Uint32Array(start[n]);
  const fill = start.slice(0, n);
  for (let t = 0; t < T; t++) {
    if (skip && skip[t] === REPEATED) continue;
    const a = tri[3 * t],
      b = tri[3 * t + 1],
      c = tri[3 * t + 2];
    const lo = a < b ? (a < c ? a : c) : b < c ? b : c;
    const hi = a > b ? (a > c ? a : c) : b > c ? b : c;
    const mid = a + b + c - lo - hi;
    const at = fill[lo]++;
    keys[at] = mid * n + hi;
    ids[at] = t;
  }
  const later: number[] = [];
  const first: number[] = [];
  for (let v = 0; v < n; v++) {
    const s = start[v];
    const e = start[v + 1];
    if (e - s < 2) continue;
    // stable sort by key (ids arrive ascending, so the earliest triangle of a set comes first)
    if (e - s > 64) {
      const order = Array.from({ length: e - s }, (_, i) => s + i).sort((x, y) => keys[x] - keys[y]);
      const k2 = order.map((i) => keys[i]);
      const i2 = order.map((i) => ids[i]);
      keys.set(k2, s);
      ids.set(i2, s);
    } else
      for (let i = s + 1; i < e; i++) {
        const k = keys[i];
        const id = ids[i];
        let j = i - 1;
        while (j >= s && keys[j] > k) {
          keys[j + 1] = keys[j];
          ids[j + 1] = ids[j];
          j--;
        }
        keys[j + 1] = k;
        ids[j + 1] = id;
      }
    let head = s;
    for (let i = s + 1; i < e; i++) {
      if (keys[i] !== keys[i - 1]) {
        head = i;
        continue;
      }
      later.push(ids[i]);
      first.push(ids[head]);
    }
  }
  const order = later.map((_, i) => i).sort((a, b) => later[a] - later[b]);
  return { later: Uint32Array.from(order, (i) => later[i]), first: Uint32Array.from(order, (i) => first[i]) };
}

/** Triangles s and t (same corners) run around them the same way. */
export function sameWinding(tri: Uint32Array, s: number, t: number): boolean {
  const a = tri[3 * s], b = tri[3 * s + 1];
  const x = tri[3 * t], y = tri[3 * t + 1], z = tri[3 * t + 2];
  return (a === x && b === y) || (a === y && b === z) || (a === z && b === x);
}

/** Sorts a[s..e) ascending: runs are short (a vertex's edges), insertion sort except for big fans. */
function sortRun(a: Uint32Array | Float64Array, s: number, e: number): void {
  if (e - s > 32) {
    a.subarray(s, e).sort();
    return;
  }
  for (let i = s + 1; i < e; i++) {
    const v = a[i];
    let j = i - 1;
    while (j >= s && a[j] > v) {
      a[j + 1] = a[j];
      j--;
    }
    a[j + 1] = v;
  }
}

export function analyzeTopology(position: Float32Array, index: Uint32Array, weld: Uint32Array | null, onProgress?: (p: number) => void): TopologyReport {
  const vertexCount = position.length / 3;
  const { tri, n } = weldedIndex(index, weld, vertexCount);
  const T = Math.floor(tri.length / 3);
  // a mesh vertex for every welded id, to draw lines and to read positions
  let rep: Uint32Array | null = null;
  if (weld) {
    rep = new Uint32Array(n);
    for (let v = 0; v < weld.length; v++) rep[weld[v]] = v;
  }
  const P = position;

  // --- degenerate triangles ---------------------------------------------------------------------------------------
  /** REPEATED triangles are left out of the edges */
  const bad = degenerateTriangles(P, index, tri);
  let degenerate = 0;
  for (let t = 0; t < T; t++) if (bad[t]) degenerate++;
  const repeated = bad;
  onProgress?.(0.08);

  // --- pieces ---------------------------------------------------------------------------------------------------
  const pieces = labelPieces(tri, n);
  const pc = pieces.count;
  const pArea = new Float64Array(pc);
  const pVolume = new Float64Array(pc);
  const pBorder = new Uint32Array(pc);
  const pNonManifold = new Uint32Array(pc);
  const pBox = new Float64Array(pc * 6);
  for (let c = 0; c < pc; c++) pBox.set([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], c * 6);
  let area = 0;
  let volume = 0;
  for (let t = 0; t < T; t++) {
    const c = pieces.of[t];
    const i = index[3 * t] * 3,
      j = index[3 * t + 1] * 3,
      k = index[3 * t + 2] * 3;
    const ax = P[i],
      ay = P[i + 1],
      az = P[i + 2];
    const bx = P[j],
      by = P[j + 1],
      bz = P[j + 2];
    const qx = P[k],
      qy = P[k + 1],
      qz = P[k + 2];
    const ux = bx - ax,
      uy = by - ay,
      uz = bz - az;
    const vx = qx - ax,
      vy = qy - ay,
      vz = qz - az;
    const cx = uy * vz - uz * vy,
      cy = uz * vx - ux * vz,
      cz = ux * vy - uy * vx;
    const ar = Math.sqrt(cx * cx + cy * cy + cz * cz) / 2;
    // signed tetrahedron against the origin: a · (b × q) / 6
    const vol = (ax * (by * qz - bz * qy) + ay * (bz * qx - bx * qz) + az * (bx * qy - by * qx)) / 6;
    pArea[c] += ar;
    pVolume[c] += vol;
    area += ar;
    volume += vol;
    const o = c * 6;
    growBox(pBox, o, ax, ay, az);
    growBox(pBox, o, bx, by, bz);
    growBox(pBox, o, qx, qy, qz);
  }
  onProgress?.(0.25);

  // --- edges: an adjacency list keyed by the lower vertex; entries are (higher vertex) * 2 + (1 when the triangle
  // runs from the lower vertex to the higher one), so a sorted run groups each edge and counts its directions -------
  const start = new Uint32Array(n + 1);
  for (let t = 0; t < T; t++) {
    if (repeated[t] === REPEATED) continue;
    const a = tri[3 * t],
      b = tri[3 * t + 1],
      c = tri[3 * t + 2];
    start[(a < b ? a : b) + 1]++;
    start[(b < c ? b : c) + 1]++;
    start[(c < a ? c : a) + 1]++;
  }
  for (let v = 0; v < n; v++) start[v + 1] += start[v];
  const other = new Uint32Array(start[n]);
  {
    const fill = start.slice(0, n);
    const put = (p: number, q: number) => {
      if (p < q) other[fill[p]++] = q * 2 + 1;
      else other[fill[q]++] = p * 2;
    };
    for (let t = 0; t < T; t++) {
      if (repeated[t] === REPEATED) continue;
      const a = tri[3 * t],
        b = tri[3 * t + 1],
        c = tri[3 * t + 2];
      put(a, b);
      put(b, c);
      put(c, a);
    }
  }
  onProgress?.(0.45);
  const vertexOf = (id: number) => (rep ? rep[id] : id);
  const borderLines = new U32List();
  const nonManifoldLines = new U32List();
  const flippedLines = new U32List();
  /** border edges as welded ids, for the holes */
  const border = new U32List();
  let edges = 0;
  let borderEdges = 0;
  let nonManifoldEdges = 0;
  let flippedEdges = 0;
  let unbalancedEdges = 0;
  let vertices = 0;
  for (let v = 0; v < n; v++) {
    const s = start[v];
    const e = start[v + 1];
    if (e - s > 1) sortRun(other, s, e);
    let i = s;
    while (i < e) {
      const q = other[i] >>> 1;
      let forward = other[i] & 1;
      let j = i + 1;
      while (j < e && other[j] >>> 1 === q) forward += other[j++] & 1;
      const k = j - i;
      edges++;
      if (2 * forward !== k) unbalancedEdges++;
      if (k === 1) {
        borderEdges++;
        border.push2(v, q);
        if (borderLines.n < 2 * LINES_MAX) borderLines.push2(vertexOf(v), vertexOf(q));
      } else if (k === 2) {
        if (forward !== 1) {
          flippedEdges++;
          if (flippedLines.n < 2 * LINES_MAX) flippedLines.push2(vertexOf(v), vertexOf(q));
        }
      } else {
        nonManifoldEdges++;
        if (nonManifoldLines.n < 2 * LINES_MAX) nonManifoldLines.push2(vertexOf(v), vertexOf(q));
      }
      i = j;
    }
  }
  // vertices used by some triangle (edges of repeated-corner triangles aside)
  {
    const used = new Uint8Array(n);
    for (let i = 0; i < tri.length - (tri.length % 3); i++) used[tri[i]] = 1;
    for (let v = 0; v < n; v++) vertices += used[v];
  }
  onProgress?.(0.65);

  // the piece of each border / non-manifold edge: the piece of its lower vertex (both ends are in the same piece)
  {
    const pieceOfVertex = new Int32Array(n).fill(-1);
    for (let t = 0; t < T; t++) {
      const c = pieces.of[t];
      pieceOfVertex[tri[3 * t]] = c;
      pieceOfVertex[tri[3 * t + 1]] = c;
      pieceOfVertex[tri[3 * t + 2]] = c;
    }
    const b = border.a;
    for (let i = 0; i < border.n; i += 2) pBorder[pieceOfVertex[b[i]]]++;
    // non-manifold lines hold mesh vertices; count again from the welded ids instead
    for (let v = 0; v < n; v++) {
      const s = start[v];
      const e = start[v + 1];
      let i = s;
      while (i < e) {
        const q = other[i] >>> 1;
        let j = i + 1;
        while (j < e && other[j] >>> 1 === q) j++;
        if (j - i > 2) pNonManifold[pieceOfVertex[v]]++;
        i = j;
      }
    }
  }

  // --- holes: chains of border edges (walked without regard to direction: flipped faces at a rim break the
  // direction, not the rim) --------------------------------------------------------------------------------------
  const holes: Hole[] = [];
  let holeCount = 0;
  if (border.n) {
    const B = border.n / 2;
    const be = border.a;
    const bStart = start; // reused: the edge lists are done
    bStart.fill(0);
    for (let i = 0; i < B; i++) {
      bStart[be[2 * i] + 1]++;
      bStart[be[2 * i + 1] + 1]++;
    }
    for (let v = 0; v < n; v++) bStart[v + 1] += bStart[v];
    const inc = new Uint32Array(2 * B);
    const fill = bStart.slice(0, n);
    for (let i = 0; i < B; i++) {
      inc[fill[be[2 * i]]++] = i;
      inc[fill[be[2 * i + 1]]++] = i;
    }
    const used = new Uint8Array(B);
    const pos = (id: number) => vertexOf(id) * 3;
    for (let e0 = 0; e0 < B; e0++) {
      if (used[e0]) continue;
      used[e0] = 1;
      const first = be[2 * e0];
      let cur = be[2 * e0 + 1];
      const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      const grow = (id: number) => {
        const p = pos(id);
        for (let k = 0; k < 3; k++) {
          if (P[p + k] < box[k]) box[k] = P[p + k];
          if (P[p + k] > box[k + 3]) box[k + 3] = P[p + k];
        }
      };
      const dist = (x: number, y: number) => {
        const p = pos(x),
          q = pos(y);
        return Math.hypot(P[p] - P[q], P[p + 1] - P[q + 1], P[p + 2] - P[q + 2]);
      };
      grow(first);
      grow(cur);
      let length = dist(first, cur);
      let count = 1;
      while (cur !== first) {
        let next = -1;
        for (let k = bStart[cur]; k < bStart[cur + 1]; k++) {
          const ei = inc[k];
          if (used[ei]) continue;
          used[ei] = 1;
          next = be[2 * ei] === cur ? be[2 * ei + 1] : be[2 * ei];
          break;
        }
        if (next < 0) break; // a chain that does not close (non-manifold rim)
        length += dist(cur, next);
        grow(next);
        count++;
        cur = next;
      }
      holeCount++;
      holes.push({ edges: count, length, min: [box[0], box[1], box[2]], max: [box[3], box[4], box[5]] });
    }
    holes.sort((a, b) => b.length - a.length);
    holes.length = Math.min(holes.length, LIST_MAX);
  }
  onProgress?.(0.8);

  // --- duplicate triangles: the same corner set (in any order) -----------------------------------------------------
  const duplicates = duplicateTriangles(tri, n, repeated).later.length;
  onProgress?.(0.95);

  const order = Array.from({ length: pc }, (_, c) => c).sort((a, b) => pieces.sizes[b] - pieces.sizes[a]);
  const list: Piece[] = order.slice(0, LIST_MAX).map((c) => ({
    triangles: pieces.sizes[c],
    area: pArea[c],
    volume: pVolume[c],
    borderEdges: pBorder[c],
    nonManifoldEdges: pNonManifold[c],
    min: [pBox[c * 6], pBox[c * 6 + 1], pBox[c * 6 + 2]],
    max: [pBox[c * 6 + 3], pBox[c * 6 + 4], pBox[c * 6 + 5]],
  }));

  return {
    triangles: T,
    vertices,
    edges,
    borderEdges,
    nonManifoldEdges,
    flippedEdges,
    degenerate,
    duplicates,
    holeCount,
    holes,
    pieceCount: pc,
    pieces: list,
    area,
    volume,
    unbalancedEdges,
    closed: T > 0 && unbalancedEdges === 0,
    manifold: nonManifoldEdges === 0,
    borderLines: borderLines.done(),
    nonManifoldLines: nonManifoldLines.done(),
    flippedLines: flippedLines.done(),
  };
}
