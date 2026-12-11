import { Plane, Sphere, Vector3, type Box3 } from 'three';
import { INTERSECTED, NOT_INTERSECTED, type MeshBVH } from 'three-mesh-bvh';

/**
 * A plane cut through a triangle mesh: one point per mesh edge the plane crosses (shared by the two triangles on that
 * edge, so the pieces join up exactly), and one segment per triangle crossed. Everything is in the mesh's own space.
 */
export interface Slice {
  /** crossing points, xyz */
  points: number[];
  /**
   * segment end points (indices into points), oriented by the winding of their triangles: on a closed mesh outer and
   * inner cut lines run opposite ways, so their signed areas add up to the material's cross-section
   */
  segments: number[];
  /** triangle crossed by each segment */
  triangles: number[];
}

/**
 * Cuts the mesh with `plane`. Vertices exactly on the plane count as being on its positive side, so every triangle has
 * either no crossing or exactly two. `weld` (MeshData.weld) joins split vertices: without it the cut lines of a mesh
 * with UV seams or hard edges would come apart at every seam.
 */
export function slice(bvh: MeshBVH, position: ArrayLike<number>, index: ArrayLike<number>, plane: Plane, weld: ArrayLike<number> | null = null): Slice {
  const points: number[] = [];
  const segments: number[] = [];
  const triangles: number[] = [];
  const pointOf = new Map<number, number>();
  const n = plane.normal;
  const c = plane.constant;
  const vertexCount = position.length / 3;
  const dist = (v: number) => n.x * position[v * 3] + n.y * position[v * 3 + 1] + n.z * position[v * 3 + 2] + c;
  const crossing = (u: number, du: number, v: number, dv: number): number => {
    const wu = weld ? weld[u] : u;
    const wv = weld ? weld[v] : v;
    const key = wu < wv ? wu * vertexCount + wv : wv * vertexCount + wu;
    let p = pointOf.get(key);
    if (p === undefined) {
      // computed from the lower vertex so both triangles on the edge get bit-identical points
      const [a, da, b, db] = wu < wv ? [u, du, v, dv] : [v, dv, u, du];
      const t = da / (da - db);
      p = points.length / 3;
      points.push(
        position[a * 3] + (position[b * 3] - position[a * 3]) * t,
        position[a * 3 + 1] + (position[b * 3 + 1] - position[a * 3 + 1]) * t,
        position[a * 3 + 2] + (position[b * 3 + 2] - position[a * 3 + 2]) * t,
      );
      pointOf.set(key, p);
    }
    return p;
  };
  bvh.shapecast({
    intersectsBounds: (box: Box3) => (plane.intersectsBox(box) ? INTERSECTED : NOT_INTERSECTED),
    intersectsTriangle: (_tri, ti: number) => {
      const a = index[ti * 3];
      const b = index[ti * 3 + 1];
      const cc = index[ti * 3 + 2];
      const da = dist(a);
      const db = dist(b);
      const dc = dist(cc);
      const sa = da >= 0;
      const sb = db >= 0;
      const sc = dc >= 0;
      if (sa === sb && sb === sc) return false;
      // the vertex alone on its side (l), with the vertices before (p) and after (q) it in winding order
      let p: number, l: number, q: number, dp: number, dl: number, dq: number, positive: boolean;
      if (sb === sc) [p, l, q, dp, dl, dq, positive] = [cc, a, b, dc, da, db, sa];
      else if (sa === sc) [p, l, q, dp, dl, dq, positive] = [a, b, cc, da, db, dc, sb];
      else [p, l, q, dp, dl, dq, positive] = [b, cc, a, db, dc, da, sc];
      const enter = crossing(p, dp, l, dl);
      const leave = crossing(l, dl, q, dq);
      if (enter === leave) return false; // repeated vertex
      // Oriented from the winding alone, not from the geometry: the two triangles on an edge then always continue the
      // line through their shared point the same way, even when it is zero length (vertex on the plane). Geometrically,
      // plane normal × segment points out of the surface.
      if (positive) segments.push(enter, leave);
      else segments.push(leave, enter);
      triangles.push(ti);
      return false;
    },
  });
  return { points, segments, triangles };
}

export interface SliceMetrics {
  /** total length of the cut lines */
  perimeter: number;
  /** area enclosed by the cut (material cross-section of a closed mesh) */
  area: number;
  /** every cut line closes on itself (false: the mesh has holes there, the area is approximate) */
  closed: boolean;
  /** number of separate cut lines */
  loops: number;
}

/** Plane coordinates: two unit axes spanning the plane. */
function planeAxes(normal: Vector3): [Vector3, Vector3] {
  const u = Math.abs(normal.x) < 0.9 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0);
  u.sub(normal.clone().multiplyScalar(u.dot(normal))).normalize();
  const v = new Vector3().crossVectors(normal, u);
  return [u, v];
}

export function sliceMetrics(s: Slice, normal: Vector3): SliceMetrics {
  const { points, segments } = s;
  const [u, v] = planeAxes(normal);
  let perimeter = 0;
  let twiceArea = 0;
  const pointCount = points.length / 3;
  const out = new Int32Array(pointCount);
  const inn = new Int32Array(pointCount);
  for (let i = 0; i < segments.length; i += 2) {
    const a = segments[i] * 3;
    const b = segments[i + 1] * 3;
    const ax = points[a] * u.x + points[a + 1] * u.y + points[a + 2] * u.z;
    const ay = points[a] * v.x + points[a + 1] * v.y + points[a + 2] * v.z;
    const bx = points[b] * u.x + points[b + 1] * u.y + points[b + 2] * u.z;
    const by = points[b] * v.x + points[b + 1] * v.y + points[b + 2] * v.z;
    perimeter += Math.hypot(points[b] - points[a], points[b + 1] - points[a + 1], points[b + 2] - points[a + 2]);
    twiceArea += ax * by - bx * ay;
    out[segments[i]]++;
    inn[segments[i + 1]]++;
  }
  let closed = true;
  for (let p = 0; p < pointCount; p++) if (out[p] !== inn[p]) closed = false;
  return { perimeter, area: Math.abs(twiceArea) / 2, closed, loops: countLoops(s) };
}

/** Connected cut lines (union-find over the segments). */
function countLoops(s: Slice): number {
  const n = s.points.length / 3;
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (x: number): number => {
    while (parent[x] !== x) x = parent[x] = parent[parent[x]];
    return x;
  };
  const used = new Uint8Array(n);
  for (const p of s.segments) used[p] = 1;
  let groups = used.reduce((sum, u) => sum + u, 0);
  for (let i = 0; i < s.segments.length; i += 2) {
    const a = find(s.segments[i]);
    const b = find(s.segments[i + 1]);
    if (a !== b) {
      parent[a] = b;
      groups--;
    }
  }
  return groups;
}

export interface TapePath {
  /** total length, bridges included */
  length: number;
  path: Vector3[];
  /** straight spans over openings in the surface (a mouth, eye holes) */
  bridges: number;
  bridgeLength: number;
  /** i where path[i - 1] → path[i] is a bridge */
  bridgeSteps: number[];
}

/** a bridge counts this many times its length: the tape leaves the surface only to cross openings */
const BRIDGE_COST = 3;

/**
 * The way a tape measure laid on the surface in the cutting plane would take from `a` (on triangle `ta`) to `b`:
 * the shortest path along the cut lines. Where the surface has an opening (a mouth slit, a hole) the tape spans it
 * in a straight line: such bridges leave and reach the surface on its outside (`freeSide`: a direction at `a` that
 * points out of the material, e.g. towards the viewer), cross no cut line, are at most `maxGap` long, and count
 * three times their length so that the tape follows the surface wherever it can. Null when b cannot be reached.
 */
export function tapePath(s: Slice, normal: Vector3, a: Vector3, ta: number, b: Vector3, tb: number, freeSide: Vector3, maxGap: number): TapePath | null {
  const segCount = s.triangles.length;
  if (!segCount) return null;
  const P = s.points.length / 3;
  const A = P;
  const B = P + 1;
  const N = P + 2;
  const [u, v] = planeAxes(normal);
  // plane coordinates (the points all lie in the plane, so 2D distances are 3D distances)
  const X = new Float64Array(N);
  const Y = new Float64Array(N);
  for (let i = 0; i < P; i++) {
    const x = s.points[i * 3];
    const y = s.points[i * 3 + 1];
    const z = s.points[i * 3 + 2];
    X[i] = x * u.x + y * u.y + z * u.z;
    Y[i] = x * v.x + y * v.y + z * v.z;
  }
  X[A] = a.dot(u);
  Y[A] = a.dot(v);
  X[B] = b.dot(u);
  Y[B] = b.dot(v);
  const dist2 = (i: number, j: number) => {
    const dx = X[j] - X[i];
    const dy = Y[j] - Y[i];
    return Math.sqrt(dx * dx + dy * dy);
  };

  const segOfTri = new Map<number, number>();
  s.triangles.forEach((t, i) => segOfTri.set(t, i));
  // a point picked right on a vertex or an edge may sit on a triangle the plane only touches: take the nearest piece
  const nearest = (n: number): number => {
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < segCount; i++) {
      const p = s.segments[i * 2];
      const q = s.segments[i * 2 + 1];
      const d = Math.hypot((X[p] + X[q]) / 2 - X[n], (Y[p] + Y[q]) / 2 - Y[n]);
      if (d < bestD) [best, bestD] = [i, d];
    }
    return best;
  };
  const sa = segOfTri.get(ta) ?? nearest(A);
  const sb = segOfTri.get(tb) ?? nearest(B);

  // surface edges: the cut segments, with a and b splitting the segments they lie on
  const from: number[] = [];
  const to: number[] = [];
  const link = (i: number, j: number) => {
    from.push(i, j);
    to.push(j, i);
  };
  for (let i = 0; i < segCount; i++) {
    const p = s.segments[i * 2];
    const q = s.segments[i * 2 + 1];
    if (i === sa || i === sb) continue;
    link(p, q);
  }
  for (const [n, seg] of [
    [A, sa],
    [B, sb],
  ]) {
    link(n, s.segments[seg * 2]);
    link(n, s.segments[seg * 2 + 1]);
  }
  if (sa === sb) link(A, B);
  // CSR adjacency
  const start = new Int32Array(N + 1);
  for (const f of from) start[f + 1]++;
  for (let i = 0; i < N; i++) start[i + 1] += start[i];
  const adj = new Int32Array(from.length);
  const fill = start.slice(0, N);
  from.forEach((f, k) => (adj[fill[f]++] = to[k]));
  /**
   * How squarely a bridge must leave the surface. Where the cut line goes on, the surface has to face the bridge
   * (the walls of a slit face each other; neighbours along a smooth surface lie sideways and are not candidates).
   * At the open end of a cut line (a hole in a single-sheet surface) the bridge may carry on sideways.
   */
  const minFacing = (n: number) => (start[n + 1] - start[n] <= 1 ? -0.5 : 0.25);

  // outward direction of the surface at every point, in the plane: plane normal × segment, rotated into 2D
  const OX = new Float64Array(N);
  const OY = new Float64Array(N);
  const addOut = (n: number, p: number, q: number) => {
    const dx = X[q] - X[p];
    const dy = Y[q] - Y[p];
    OX[n] -= dy;
    OY[n] += dx;
  };
  for (let i = 0; i < segCount; i++) {
    const p = s.segments[i * 2];
    const q = s.segments[i * 2 + 1];
    addOut(p, p, q);
    addOut(q, p, q);
    if (i === sa) addOut(A, p, q);
    if (i === sb) addOut(B, p, q);
  }
  // the winding may be inside out: trust the side a was picked from
  const fx = freeSide.dot(u);
  const fy = freeSide.dot(v);
  const flip = OX[A] * fx + OY[A] * fy < 0 ? -1 : 1;
  for (let i = 0; i < N; i++) {
    const l = Math.hypot(OX[i], OY[i]);
    OX[i] = l > 0 ? (OX[i] / l) * flip : 0;
    OY[i] = l > 0 ? (OY[i] / l) * flip : 0;
  }

  // grids: points for bridge candidates (a quarter of the gap: the cells scanned hug the circle), segments for crossing tests
  const cell = Math.max(maxGap / 4, 1e-9);
  const key = (x: number, y: number, c: number) => (Math.floor(x / c) + 0x8000) * 0x10000 + (Math.floor(y / c) + 0x8000);
  const pointGrid = new Map<number, number[]>();
  for (let i = 0; i < N; i++) {
    const k = key(X[i], Y[i], cell);
    const list = pointGrid.get(k);
    if (list) list.push(i);
    else pointGrid.set(k, [i]);
  }
  const segCell = cell;
  const segGrid = new Map<number, number[]>();
  for (let i = 0; i < segCount; i++) {
    const p = s.segments[i * 2];
    const q = s.segments[i * 2 + 1];
    const x0 = Math.floor(Math.min(X[p], X[q]) / segCell);
    const x1 = Math.floor(Math.max(X[p], X[q]) / segCell);
    const y0 = Math.floor(Math.min(Y[p], Y[q]) / segCell);
    const y1 = Math.floor(Math.max(Y[p], Y[q]) / segCell);
    for (let gx = x0; gx <= x1; gx++) {
      for (let gy = y0; gy <= y1; gy++) {
        const k = (gx + 0x8000) * 0x10000 + (gy + 0x8000);
        const list = segGrid.get(k);
        if (list) list.push(i);
        else segGrid.set(k, [i]);
      }
    }
  }
  const orient = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  /** the straight line p–q crosses a cut line (it would pass through material) */
  const crosses = (p: number, q: number): boolean => {
    const x0 = Math.floor(Math.min(X[p], X[q]) / segCell);
    const x1 = Math.floor(Math.max(X[p], X[q]) / segCell);
    const y0 = Math.floor(Math.min(Y[p], Y[q]) / segCell);
    const y1 = Math.floor(Math.max(Y[p], Y[q]) / segCell);
    for (let gx = x0; gx <= x1; gx++) {
      for (let gy = y0; gy <= y1; gy++) {
        for (const i of segGrid.get((gx + 0x8000) * 0x10000 + (gy + 0x8000)) ?? []) {
          const r = s.segments[i * 2];
          const t = s.segments[i * 2 + 1];
          if (r === p || r === q || t === p || t === q) continue;
          const o1 = orient(X[p], Y[p], X[q], Y[q], X[r], Y[r]);
          const o2 = orient(X[p], Y[p], X[q], Y[q], X[t], Y[t]);
          if (o1 * o2 >= 0) continue;
          const o3 = orient(X[r], Y[r], X[t], Y[t], X[p], Y[p]);
          const o4 = orient(X[r], Y[r], X[t], Y[t], X[q], Y[q]);
          if (o3 * o4 < 0) return true;
        }
      }
    }
    return false;
  };

  // A* from a to b (the straight distance to b never overestimates: every step costs at least its length).
  // Heap entries are steps: whether a bridge crosses a cut line is only checked when it would settle its point.
  const h = (n: number) => dist2(n, B);
  const dist = new Float64Array(N).fill(Infinity);
  const prev = new Int32Array(N).fill(-1);
  const viaBridge = new Uint8Array(N);
  const done = new Uint8Array(N);
  const heap = new MinHeap();
  const stepNode: number[] = [];
  const stepCost: number[] = [];
  const stepFrom: number[] = [];
  const stepBridge: number[] = [];
  const push = (node: number, cost: number, fromNode: number, bridge: number) => {
    heap.push(stepNode.length, cost + h(node));
    stepNode.push(node);
    stepCost.push(cost);
    stepFrom.push(fromNode);
    stepBridge.push(bridge);
  };
  dist[A] = 0;
  push(A, 0, -1, 0);
  while (heap.size) {
    const id = heap.pop();
    const p = stepNode[id];
    const g = stepCost[id];
    if (done[p] || g > dist[p]) continue;
    if (stepBridge[id]) {
      if (crosses(stepFrom[id], p)) continue;
      dist[p] = g;
    }
    prev[p] = stepFrom[id];
    viaBridge[p] = stepBridge[id];
    done[p] = 1;
    if (p === B) break;
    for (let k = start[p]; k < start[p + 1]; k++) {
      const q = adj[k];
      const nd = g + dist2(p, q);
      if (!done[q] && nd < dist[q]) {
        dist[q] = nd;
        push(q, nd, p, 0);
      }
    }
    if (OX[p] === 0 && OY[p] === 0) continue;
    const facingP = minFacing(p);
    const gx = Math.floor(X[p] / cell);
    const gy = Math.floor(Y[p] / cell);
    for (let cx = gx - 4; cx <= gx + 4; cx++) {
      for (let cy = gy - 4; cy <= gy + 4; cy++) {
        // nearest corner of the cell still within reach?
        const ex = Math.max(0, Math.abs(cx - gx) - 1) * cell;
        const ey = Math.max(0, Math.abs(cy - gy) - 1) * cell;
        if (ex * ex + ey * ey > maxGap * maxGap) continue;
        for (const q of pointGrid.get((cx + 0x8000) * 0x10000 + (cy + 0x8000)) ?? []) {
          if (done[q] || q === p) continue;
          const d = dist2(p, q);
          if (d > maxGap) continue;
          const nd = g + BRIDGE_COST * d;
          if (nd >= dist[q]) continue;
          if (d > 0) {
            const dx = (X[q] - X[p]) / d;
            const dy = (Y[q] - Y[p]) / d;
            if (dx * OX[p] + dy * OY[p] < facingP) continue;
            if (-(dx * OX[q] + dy * OY[q]) < minFacing(q)) continue;
          }
          push(q, nd, p, d > 0 ? 1 : 0);
        }
      }
    }
  }
  if (!done[B]) return null;
  const nodes: number[] = [];
  for (let n = B; n !== -1; n = prev[n]) nodes.push(n);
  nodes.reverse();
  const at = (n: number) => (n === A ? a.clone() : n === B ? b.clone() : new Vector3(s.points[n * 3], s.points[n * 3 + 1], s.points[n * 3 + 2]));
  const path = nodes.map(at);
  let length = 0;
  let bridgeLength = 0;
  const bridgeSteps: number[] = [];
  for (let i = 1; i < nodes.length; i++) {
    const d = path[i].distanceTo(path[i - 1]);
    length += d;
    if (viaBridge[nodes[i]] && d > 0) {
      bridgeSteps.push(i);
      bridgeLength += d;
    }
  }
  return { length, path, bridges: bridgeSteps.length, bridgeLength, bridgeSteps };
}

/** Binary min-heap of node numbers by priority (duplicates allowed; stale entries are skipped by the caller). */
class MinHeap {
  private nodes: number[] = [];
  private keys: number[] = [];

  get size(): number {
    return this.nodes.length;
  }

  push(node: number, key: number): void {
    const n = this.nodes;
    const k = this.keys;
    let i = n.length;
    n.push(node);
    k.push(key);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (k[parent] <= key) break;
      n[i] = n[parent];
      k[i] = k[parent];
      i = parent;
    }
    n[i] = node;
    k[i] = key;
  }

  pop(): number {
    const n = this.nodes;
    const k = this.keys;
    const top = n[0];
    const lastNode = n.pop()!;
    const lastKey = k.pop()!;
    if (n.length) {
      let i = 0;
      for (;;) {
        let c = i * 2 + 1;
        if (c >= n.length) break;
        if (c + 1 < n.length && k[c + 1] < k[c]) c++;
        if (k[c] >= lastKey) break;
        n[i] = n[c];
        k[i] = k[c];
        i = c;
      }
      n[i] = lastNode;
      k[i] = lastKey;
    }
    return top;
  }
}

/**
 * The cutting plane for a surface measurement between a and b: contains both points and the average of their surface
 * normals, so it stands upright on the surface like a tape measure would. Null when the points are too close.
 */
export function tapePlane(a: Vector3, na: Vector3, b: Vector3, nb: Vector3): Plane | null {
  const ab = b.clone().sub(a);
  if (ab.lengthSq() < 1e-18) return null;
  let up = na.clone().add(nb);
  if (up.lengthSq() < 1e-12) up = na.clone();
  const normal = new Vector3().crossVectors(ab, up);
  if (normal.lengthSq() < 1e-18 * ab.lengthSq()) {
    // normals along the line: any plane containing the line will do
    const helper = Math.abs(ab.x) < Math.abs(ab.y) ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0);
    normal.crossVectors(ab, helper);
  }
  return new Plane().setFromNormalAndCoplanarPoint(normal.normalize(), a);
}

/**
 * Area-weighted average normal of the surface within `radius` of `center`, counting only triangles facing the same way
 * as `reference` (so the opposite wall of a thin shell does not cancel it out). Smooths away sculpted detail such as
 * pores, which would tilt a single triangle's normal. Zero vector when nothing is in range.
 */
export function smoothNormal(bvh: MeshBVH, position: ArrayLike<number>, index: ArrayLike<number>, center: Vector3, radius: number, reference: Vector3): Vector3 {
  const sphere = new Sphere(center, radius);
  const r2 = radius * radius;
  const sum = new Vector3();
  bvh.shapecast({
    intersectsBounds: (box: Box3) => (sphere.intersectsBox(box) ? INTERSECTED : NOT_INTERSECTED),
    intersectsTriangle: (_tri, ti: number) => {
      const a = index[ti * 3] * 3;
      const b = index[ti * 3 + 1] * 3;
      const c = index[ti * 3 + 2] * 3;
      const mx = (position[a] + position[b] + position[c]) / 3 - center.x;
      const my = (position[a + 1] + position[b + 1] + position[c + 1]) / 3 - center.y;
      const mz = (position[a + 2] + position[b + 2] + position[c + 2]) / 3 - center.z;
      if (mx * mx + my * my + mz * mz > r2) return false;
      const ux = position[b] - position[a];
      const uy = position[b + 1] - position[a + 1];
      const uz = position[b + 2] - position[a + 2];
      const vx = position[c] - position[a];
      const vy = position[c + 1] - position[a + 1];
      const vz = position[c + 2] - position[a + 2];
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      if (nx * reference.x + ny * reference.y + nz * reference.z <= 0) return false;
      sum.x += nx;
      sum.y += ny;
      sum.z += nz;
      return false;
    },
  });
  return sum.lengthSq() > 0 ? sum.normalize() : sum;
}

/** Unit normal of triangle `t` (by its winding), in the mesh's own space. */
export function triangleNormal(position: ArrayLike<number>, index: ArrayLike<number>, t: number): Vector3 {
  const v = (k: number) => new Vector3(position[index[t * 3 + k] * 3], position[index[t * 3 + k] * 3 + 1], position[index[t * 3 + k] * 3 + 2]);
  const a = v(0);
  return v(1).sub(a).cross(v(2).sub(a)).normalize();
}
