import { degenerateTriangles, duplicateTriangles, labelPieces, REPEATED, sameWinding, weldedIndex } from '../analysis/topology';
import type { MeshData, MeshGroup } from '../fbx/geometry';
import { subsetMesh } from './mesh';

export interface RepairOptions {
  /**
   * extra copies of a face go; a face and its reverse (a sheet of no thickness) both go; so do faces with a corner
   * used twice (they have no proper edges). Faces without area but with three corners stay: they sit between others,
   * and taking them out would leave a slit.
   */
  duplicates: boolean;
  /** connected pieces with fewer triangles go (0: none); the largest piece always stays */
  minPieceTriangles: number;
  /** holes with at most this many border edges are filled (0: none) */
  maxHoleEdges: number;
}

export interface RepairResult {
  data: MeshData;
  /** faces removed as copies (both faces of a back-to-back pair count) */
  duplicates: number;
  /** faces with a corner used twice, removed */
  degenerate: number;
  pieces: number;
  /** triangles of the pieces removed */
  pieceTriangles: number;
  holes: number;
  /** holes left open: bigger than maxHoleEdges, or rims that do not close into a loop */
  holesLeft: number;
}

/** What a repair takes out and fills in (worked out in a worker from positions and the index alone). */
export interface RepairPlan {
  /** 1 for each triangle that goes */
  drop: Uint8Array<ArrayBuffer>;
  /** rims to fill: mesh vertices in the direction the faces around run along them */
  fills: number[][];
  duplicates: number;
  degenerate: number;
  pieces: number;
  pieceTriangles: number;
  holesLeft: number;
}

/**
 * Mesh clean-up: removes duplicate and degenerate faces and small loose pieces, then fills small holes (a triangle,
 * or a fan around the rim's centre, wound to match the faces around it). Null when there was nothing to do.
 */
export function repairMesh(src: MeshData, opts: RepairOptions): RepairResult | null {
  const plan = planRepair(src.position, src.index, src.weld, opts);
  return plan ? applyRepair(src, plan) : null;
}

export function planRepair(position: Float32Array, index: Uint32Array, weld: Uint32Array | null, opts: RepairOptions): RepairPlan | null {
  const vertexCount = position.length / 3;
  const { tri, n } = weldedIndex(index, weld, vertexCount);
  const T = Math.floor(tri.length / 3);
  const drop = new Uint8Array(T);
  const bad = degenerateTriangles(position, index, tri);
  let degenerate = 0;
  let duplicates = 0;
  let pieces = 0;
  let pieceTriangles = 0;
  if (opts.duplicates) {
    for (let t = 0; t < T; t++) {
      if (bad[t] === REPEATED) {
        drop[t] = 1;
        degenerate++;
      }
    }
    const d = duplicateTriangles(tri, n, bad);
    const remove = (t: number) => {
      if (drop[t]) return;
      drop[t] = 1;
      duplicates++;
    };
    for (let i = 0; i < d.later.length; i++) {
      remove(d.later[i]);
      // back to back: the pair encloses nothing (a fin, or a seam sewn twice)
      if (!sameWinding(tri, d.first[i], d.later[i])) remove(d.first[i]);
    }
  }
  if (opts.minPieceTriangles > 0) {
    const lab = labelPieces(tri, n);
    let largest = 0;
    for (let c = 0; c < lab.count; c++) largest = Math.max(largest, lab.sizes[c]);
    const min = Math.min(opts.minPieceTriangles, largest);
    for (let c = 0; c < lab.count; c++) if (lab.sizes[c] < min) pieces++;
    if (pieces) {
      for (let t = 0; t < T; t++) {
        if (lab.sizes[lab.of[t]] >= min || drop[t]) continue;
        drop[t] = 1;
        pieceTriangles++;
      }
    }
  }

  const loops = opts.maxHoleEdges > 0 ? holeLoops(tri, n, drop, bad) : [];
  const fills = loops.filter((l) => l.closed && l.ids.length >= 3 && l.ids.length <= opts.maxHoleEdges);
  const holesLeft = loops.length - fills.length;
  if (!duplicates && !degenerate && !pieces && !fills.length) return null;
  // a mesh vertex for each welded id on the rims
  let rep: Uint32Array | null = null;
  if (weld) {
    rep = new Uint32Array(n);
    for (let v = 0; v < weld.length; v++) rep[weld[v]] = v;
  }
  return {
    drop,
    fills: fills.map((l) => (rep ? l.ids.map((id) => rep[id]) : l.ids)),
    duplicates,
    degenerate,
    pieces,
    pieceTriangles,
    holesLeft,
  };
}

/** Builds the repaired mesh: the plan's faces taken out, its rims filled (a centre vertex for rims of four or more). */
export function applyRepair(src: MeshData, plan: RepairPlan): RepairResult {
  const { drop, fills } = plan;
  const vertexCount = src.position.length / 3;
  let nextWeld = 0;
  if (src.weld) for (let v = 0; v < src.weld.length; v++) nextWeld = Math.max(nextWeld, src.weld[v] + 1);
  const ext = extend(src, fills.filter((l) => l.length > 3).length);
  let nextVertex = vertexCount;
  const fillTris: number[] = [];
  for (const vs of fills) {
    const m = vs.length;
    if (m === 3) {
      // the rim runs v0 → v1 → v2 along its faces: the fill runs the other way
      fillTris.push(vs[2], vs[1], vs[0]);
      continue;
    }
    const c = nextVertex++;
    centre(ext, src, vs, c);
    if (ext.weld) ext.weld[c] = nextWeld++;
    for (let i = 0; i < m; i++) fillTris.push(vs[(i + 1) % m], vs[i], c);
  }

  // kept faces group by group; the fills join the largest group
  let target = 0;
  src.groups.forEach((g, i) => {
    if (g.count > src.groups[target].count) target = i;
  });
  const index = new Uint32Array(src.index.length + fillTris.length);
  const groups: MeshGroup[] = [];
  let k = 0;
  src.groups.forEach((g, gi) => {
    const from = k;
    for (let i = g.start; i < g.start + g.count; i += 3) {
      if (drop[i / 3]) continue;
      index[k++] = src.index[i];
      index[k++] = src.index[i + 1];
      index[k++] = src.index[i + 2];
    }
    if (gi === target) for (const v of fillTris) index[k++] = v;
    if (k > from) groups.push({ start: from, count: k - from, material: g.material });
  });
  return {
    data: subsetMesh(ext, index.subarray(0, k), groups, true),
    duplicates: plan.duplicates,
    degenerate: plan.degenerate,
    pieces: plan.pieces,
    pieceTriangles: plan.pieceTriangles,
    holes: fills.length,
    holesLeft: plan.holesLeft,
  };
}

interface Loop {
  /** welded ids around the rim, in the direction its faces run along it */
  ids: number[];
  closed: boolean;
}

/** Rims of the holes left by the kept faces, as loops of welded vertex ids. */
function holeLoops(tri: Uint32Array, n: number, drop: Uint8Array, bad: Uint8Array): Loop[] {
  const T = Math.floor(tri.length / 3);
  // edges keyed by the lower vertex: (higher vertex) * 2 + (1 when the face runs lower → higher)
  const start = new Uint32Array(n + 1);
  const skip = (t: number) => drop[t] === 1 || bad[t] === REPEATED;
  for (let t = 0; t < T; t++) {
    if (skip(t)) continue;
    const a = tri[3 * t], b = tri[3 * t + 1], c = tri[3 * t + 2];
    start[(a < b ? a : b) + 1]++;
    start[(b < c ? b : c) + 1]++;
    start[(c < a ? c : a) + 1]++;
  }
  for (let v = 0; v < n; v++) start[v + 1] += start[v];
  const other = new Uint32Array(start[n]);
  const fill = start.slice(0, n);
  const put = (p: number, q: number) => {
    if (p < q) other[fill[p]++] = q * 2 + 1;
    else other[fill[q]++] = p * 2;
  };
  for (let t = 0; t < T; t++) {
    if (skip(t)) continue;
    const a = tri[3 * t], b = tri[3 * t + 1], c = tri[3 * t + 2];
    put(a, b);
    put(b, c);
    put(c, a);
  }
  // border edges, directed as their face runs along them
  const from: number[] = [];
  const to: number[] = [];
  for (let v = 0; v < n; v++) {
    const s = start[v];
    const e = start[v + 1];
    if (e === s) continue;
    other.subarray(s, e).sort();
    let i = s;
    while (i < e) {
      const q = other[i] >>> 1;
      let j = i + 1;
      while (j < e && other[j] >>> 1 === q) j++;
      if (j - i === 1) {
        if (other[i] & 1) {
          from.push(v);
          to.push(q);
        } else {
          from.push(q);
          to.push(v);
        }
      }
      i = j;
    }
  }
  const B = from.length;
  if (!B) return [];
  // outgoing border edges per vertex
  const out = new Map<number, number[]>();
  for (let i = 0; i < B; i++) {
    const list = out.get(from[i]);
    if (list) list.push(i);
    else out.set(from[i], [i]);
  }
  const used = new Uint8Array(B);
  const loops: Loop[] = [];
  for (let e0 = 0; e0 < B; e0++) {
    if (used[e0]) continue;
    used[e0] = 1;
    const ids = [from[e0]];
    let cur = to[e0];
    let closed = true;
    while (cur !== ids[0]) {
      const next = out.get(cur)?.find((i) => !used[i]);
      if (next === undefined) {
        closed = false;
        break;
      }
      used[next] = 1;
      ids.push(cur);
      cur = to[next];
    }
    loops.push({ ids, closed });
  }
  return loops;
}

/** `src`'s arrays with room for `extra` more vertices. */
function extend(src: MeshData, extra: number): MeshData {
  if (!extra) return src;
  const grow = <T extends Float32Array<ArrayBuffer> | Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>>(a: T, k: number): T => {
    const b = new (a.constructor as new (n: number) => T)(a.length + extra * k);
    b.set(a);
    return b;
  };
  return {
    ...src,
    position: grow(src.position, 3),
    normal: src.normal ? grow(src.normal, 3) : null,
    color: src.color ? grow(src.color, 4) : null,
    uv: src.uv ? grow(src.uv, 2) : null,
    weld: src.weld ? grow(src.weld, 1) : null,
  };
}

/** Vertex `c` of `ext` becomes the average of the rim vertices `vs` (position, normal, colour, UV). */
function centre(ext: MeshData, src: MeshData, vs: number[], c: number): void {
  const avg = (from: ArrayLike<number>, to: { [i: number]: number }, k: number, round: boolean) => {
    for (let j = 0; j < k; j++) {
      let s = 0;
      for (const v of vs) s += from[v * k + j];
      to[c * k + j] = round ? Math.round(s / vs.length) : s / vs.length;
    }
  };
  avg(src.position, ext.position, 3, false);
  if (src.normal && ext.normal) {
    avg(src.normal, ext.normal, 3, false);
    const N = ext.normal;
    const len = Math.hypot(N[c * 3], N[c * 3 + 1], N[c * 3 + 2]) || 1;
    for (let j = 0; j < 3; j++) N[c * 3 + j] /= len;
  }
  if (src.color && ext.color) avg(src.color, ext.color, 4, true);
  if (src.uv && ext.uv) avg(src.uv, ext.uv, 2, false);
}
