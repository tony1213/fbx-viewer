import { ShapeUtils, Vector2 } from 'three';
import type { MeshData, MeshGroup } from '../fbx/geometry';
import { finishMesh } from './mesh';

export interface CropPlane {
  /** unit normal pointing into the kept side (n·p + constant ≥ 0 is kept), in the mesh's own coordinates */
  normal: [number, number, number];
  constant: number;
}

export interface CropResult {
  data: MeshData;
  /** triangles removed (cut triangles count as kept) */
  removed: number;
  /** loops of the cut that were closed with a cap */
  capped: number;
  /** loops of the cut that could not be closed (the mesh is open or not manifold there) */
  open: number;
}

/**
 * Removes the part of a mesh on the negative side of a plane. Triangles across the plane are cut exactly (new vertices
 * on the plane, attributes interpolated); with `cap`, every closed loop of the cut is filled, so a closed mesh stays
 * closed. Null when the plane removes nothing; the result can be empty.
 */
export function cropMesh(src: MeshData, plane: CropPlane, cap: boolean): CropResult | null {
  const { position, index } = src;
  const n = position.length / 3;
  const [nx, ny, nz] = plane.normal;
  const dist = new Float64Array(n);
  let anyRemoved = false;
  for (let v = 0; v < n; v++) {
    const d = nx * position[v * 3] + ny * position[v * 3 + 1] + nz * position[v * 3 + 2] + plane.constant;
    dist[v] = d;
    if (d < 0) anyRemoved = true;
  }
  if (!anyRemoved) return null;

  // new vertices on cut edges: ids n, n+1, …; each remembers its edge (kept end u, removed end w) and where on it
  const cutOf = new Map<number, number>();
  const cutU: number[] = [];
  const cutW: number[] = [];
  const cutT: number[] = [];
  /** the point where edge (u kept, w removed) meets the plane: u itself when u lies on the plane */
  const cut = (u: number, w: number): number => {
    if (dist[u] === 0) return u;
    const key = u * n + w;
    let id = cutOf.get(key);
    if (id === undefined) {
      id = n + cutU.length;
      cutOf.set(key, id);
      cutU.push(u);
      cutW.push(w);
      cutT.push(dist[u] / (dist[u] - dist[w]));
    }
    return id;
  };

  const out = new Uint32Array(index.length + 3 * 64);
  let outLen = 0;
  let grow = out;
  const push = (a: number, b: number, c: number) => {
    if (a === b || b === c || c === a) return;
    if (outLen + 3 > grow.length) {
      const bigger = new Uint32Array(grow.length * 2);
      bigger.set(grow);
      grow = bigger;
    }
    grow[outLen++] = a;
    grow[outLen++] = b;
    grow[outLen++] = c;
  };
  // the cut as half-edges of the kept triangles: from → to, in their winding
  const segFrom: number[] = [];
  const segTo: number[] = [];
  const groups: MeshGroup[] = [];
  let removed = 0;
  for (const g of src.groups) {
    const start = outLen;
    for (let t = g.start; t < g.start + g.count; t += 3) {
      const a = index[t];
      const b = index[t + 1];
      const c = index[t + 2];
      const ka = dist[a] >= 0;
      const kb = dist[b] >= 0;
      const kc = dist[c] >= 0;
      if (ka && kb && kc) {
        push(a, b, c);
        continue;
      }
      if (!ka && !kb && !kc) {
        removed++;
        continue;
      }
      // the lone vertex l (alone on its side) with its neighbours p → l → q in winding order
      let p: number, l: number, q: number;
      if (ka === kb) [p, l, q] = [b, c, a];
      else if (kb === kc) [p, l, q] = [c, a, b];
      else [p, l, q] = [a, b, c];
      if (dist[l] >= 0) {
        // only l kept: the triangle X(p,l), l, X(l,q); along the cut its edge runs X(l,q) → X(p,l)
        const xpl = cut(l, p);
        const xlq = cut(l, q);
        push(xpl, l, xlq);
        if (xlq !== xpl) {
          segFrom.push(xlq);
          segTo.push(xpl);
        }
      } else {
        // l removed: the quad p, X(p,l), X(l,q), q; along the cut its edge runs X(p,l) → X(l,q)
        const xpl = cut(p, l);
        const xlq = cut(q, l);
        push(p, xpl, xlq);
        push(p, xlq, q);
        if (xlq !== xpl) {
          segFrom.push(xpl);
          segTo.push(xlq);
        }
      }
    }
    if (outLen > start) groups.push({ start, count: outLen - start, material: g.material });
  }

  // caps: the cut's loops, filled in the plane, facing away from the kept part (−normal)
  const capTris: number[] = [];
  let capped = 0;
  let open = 0;
  if (cap && segFrom.length) {
    const loops = chainLoops(segFrom, segTo);
    open = loops.open;
    const pointOf = (id: number): [number, number, number] => {
      if (id < n) return [position[id * 3], position[id * 3 + 1], position[id * 3 + 2]];
      const k = id - n;
      const u = cutU[k] * 3;
      const w = cutW[k] * 3;
      const t = cutT[k];
      return [position[u] + (position[w] - position[u]) * t, position[u + 1] + (position[w + 1] - position[u + 1]) * t, position[u + 2] + (position[w + 2] - position[u + 2]) * t];
    };
    const tris = fillLoops(loops.loops, pointOf, plane.normal);
    capped = tris.loops;
    capTris.push(...tris.triangles);
  }

  // compact: kept original vertices, cut vertices, then cap copies of the loop vertices (own normal: −plane normal)
  const used = new Int32Array(n + cutU.length).fill(-1);
  let count = 0;
  for (let i = 0; i < outLen; i++) if (used[grow[i]] < 0) used[grow[i]] = count++;
  const capVertex = new Map<number, number>();
  for (const id of capTris) {
    if (!capVertex.has(id)) capVertex.set(id, count + capVertex.size);
  }
  const total = count + capVertex.size;
  const vertexIndex = new Uint32Array(outLen + capTris.length);
  for (let i = 0; i < outLen; i++) vertexIndex[i] = used[grow[i]];
  for (let i = 0; i < capTris.length; i++) vertexIndex[outLen + i] = capVertex.get(capTris[i])!;
  if (capTris.length) {
    // caps take the material of the last group
    const last = groups[groups.length - 1];
    if (last) last.count += capTris.length;
    else groups.push({ start: outLen, count: capTris.length, material: src.groups[0]?.material ?? 0 });
  }

  const pos = new Float32Array(total * 3);
  const nor = src.normal ? new Float32Array(total * 3) : null;
  const col = src.color ? new Uint16Array(total * 4) : null;
  const uv = src.uv ? new Float32Array(total * 2) : null;
  const weldOut = src.weld || capVertex.size ? new Uint32Array(total) : null;
  let weldBase = n;
  if (src.weld) for (let i = 0; i < src.weld.length; i++) if (src.weld[i] >= weldBase) weldBase = src.weld[i] + 1;
  /** weld id of a source id: the file's for original vertices; for cut vertices one per welded edge */
  const cutWeld = new Map<number, number>();
  const weldOf = (id: number): number => {
    if (id < n) return src.weld ? src.weld[id] : id;
    const k = id - n;
    const wu = src.weld ? src.weld[cutU[k]] : cutU[k];
    const ww = src.weld ? src.weld[cutW[k]] : cutW[k];
    const key = wu * (weldBase + 1) + ww;
    let w = cutWeld.get(key);
    if (w === undefined) {
      w = weldBase + cutWeld.size;
      cutWeld.set(key, w);
    }
    return w;
  };
  const write = (id: number, to: number, capNormal: boolean) => {
    if (id < n) {
      for (let j = 0; j < 3; j++) pos[to * 3 + j] = position[id * 3 + j];
      if (nor && src.normal) for (let j = 0; j < 3; j++) nor[to * 3 + j] = src.normal[id * 3 + j];
      if (col && src.color) for (let j = 0; j < 4; j++) col[to * 4 + j] = src.color[id * 4 + j];
      if (uv && src.uv) for (let j = 0; j < 2; j++) uv[to * 2 + j] = src.uv[id * 2 + j];
    } else {
      const k = id - n;
      const u = cutU[k];
      const w = cutW[k];
      const t = cutT[k];
      for (let j = 0; j < 3; j++) pos[to * 3 + j] = position[u * 3 + j] + (position[w * 3 + j] - position[u * 3 + j]) * t;
      if (nor && src.normal) {
        const x = src.normal[u * 3] + (src.normal[w * 3] - src.normal[u * 3]) * t;
        const y = src.normal[u * 3 + 1] + (src.normal[w * 3 + 1] - src.normal[u * 3 + 1]) * t;
        const z = src.normal[u * 3 + 2] + (src.normal[w * 3 + 2] - src.normal[u * 3 + 2]) * t;
        const len = Math.hypot(x, y, z) || 1;
        nor[to * 3] = x / len;
        nor[to * 3 + 1] = y / len;
        nor[to * 3 + 2] = z / len;
      }
      if (col && src.color) for (let j = 0; j < 4; j++) col[to * 4 + j] = Math.round(src.color[u * 4 + j] + (src.color[w * 4 + j] - src.color[u * 4 + j]) * t);
      if (uv && src.uv) for (let j = 0; j < 2; j++) uv[to * 2 + j] = src.uv[u * 2 + j] + (src.uv[w * 2 + j] - src.uv[u * 2 + j]) * t;
    }
    if (capNormal && nor) {
      nor[to * 3] = -nx;
      nor[to * 3 + 1] = -ny;
      nor[to * 3 + 2] = -nz;
    }
    if (weldOut) weldOut[to] = weldOf(id);
  };
  for (let id = 0; id < used.length; id++) if (used[id] >= 0) write(id, used[id], false);
  for (const [id, to] of capVertex) write(id, to, true);

  const data = finishMesh(src, { position: pos, normal: nor, color: col, uv, weld: weldOut, index: vertexIndex, groups });
  return { data, removed, capped, open };
}

/** Joins half-edges into closed loops; pieces that do not close (open or non-manifold meshes) are counted. */
function chainLoops(from: number[], to: number[]): { loops: number[][]; open: number } {
  const next = new Map<number, number[]>();
  for (let i = 0; i < from.length; i++) {
    let list = next.get(from[i]);
    if (!list) next.set(from[i], (list = []));
    list.push(i);
  }
  const used = new Uint8Array(from.length);
  const loops: number[][] = [];
  let open = 0;
  for (let s = 0; s < from.length; s++) {
    if (used[s]) continue;
    const loop: number[] = [];
    let e = s;
    let closed = false;
    while (true) {
      used[e] = 1;
      loop.push(from[e]);
      if (to[e] === from[s]) {
        closed = true;
        break;
      }
      const cand = next.get(to[e])?.find((i) => !used[i]);
      if (cand === undefined) break;
      e = cand;
    }
    if (closed && loop.length >= 3) loops.push(loop);
    else open++;
  }
  return { loops, open };
}

/**
 * Triangulates closed loops lying in a plane: loops inside an odd number of others are holes of the loop just around
 * them. Triangles come out wound to face −normal. Returns them as triples of the loops' ids.
 */
function fillLoops(loops: number[][], pointOf: (id: number) => [number, number, number], normal: [number, number, number]): { triangles: number[]; loops: number } {
  // plane axes u, v with u × v = −normal, so that counter-clockwise in (u, v) faces −normal
  const [nx, ny, nz] = normal;
  const ax = Math.abs(nx) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  let ux = ny * ax[2] - nz * ax[1];
  let uy = nz * ax[0] - nx * ax[2];
  let uz = nx * ax[1] - ny * ax[0];
  const ul = Math.hypot(ux, uy, uz);
  ux /= ul;
  uy /= ul;
  uz /= ul;
  // v = (−n) × u
  const vx = -(ny * uz - nz * uy);
  const vy = -(nz * ux - nx * uz);
  const vz = -(nx * uy - ny * ux);
  const flat = loops.map((loop) =>
    loop.map((id) => {
      const [x, y, z] = pointOf(id);
      return new Vector2(x * ux + y * uy + z * uz, x * vx + y * vy + z * vz);
    }),
  );
  const area = flat.map((pts) => {
    let a = 0;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += pts[j].x * pts[i].y - pts[i].x * pts[j].y;
    return a / 2;
  });
  const inside = (pt: Vector2, poly: Vector2[]) => {
    let c = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i];
      const b = poly[j];
      if (a.y > pt.y !== b.y > pt.y && pt.x < ((b.x - a.x) * (pt.y - a.y)) / (b.y - a.y) + a.x) c = !c;
    }
    return c;
  };
  // the loops around each loop, smallest first
  const parents = flat.map((pts, i) =>
    flat
      .map((_, j) => j)
      .filter((j) => j !== i && Math.abs(area[j]) > Math.abs(area[i]) && inside(pts[0], flat[j]))
      .sort((a, b) => Math.abs(area[a]) - Math.abs(area[b])),
  );
  const triangles: number[] = [];
  let filled = 0;
  flat.forEach((pts, i) => {
    if (parents[i].length % 2 === 1) return; // a hole
    const holes = flat.map((_, j) => j).filter((j) => parents[j].length === parents[i].length + 1 && parents[j][0] === i);
    // copies: ShapeUtils drops a last point equal to the first, in place
    const rings = [pts, ...holes.map((j) => flat[j])].map((r) => [...r]);
    const ringIds = [loops[i], ...holes.map((j) => loops[j])];
    const faces = ShapeUtils.triangulateShape(rings[0], rings.slice(1));
    const all = rings.flat();
    const ids = rings.flatMap((r, k) => ringIds[k].slice(0, r.length));
    for (const [a, b, c] of faces) {
      // counter-clockwise in (u, v) faces −normal
      const [pa, pb, pc] = [all[a], all[b], all[c]];
      const ccw = (pb.x - pa.x) * (pc.y - pa.y) - (pb.y - pa.y) * (pc.x - pa.x) > 0;
      if (ccw) triangles.push(ids[a], ids[b], ids[c]);
      else triangles.push(ids[a], ids[c], ids[b]);
    }
    filled++;
  });
  return { triangles, loops: filled };
}
