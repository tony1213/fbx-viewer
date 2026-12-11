import type { MeshData, MeshGroup } from '../fbx/geometry';
import { surfaceMetrics, vertexNormals } from '../fbx/geometry';

/**
 * A mesh made of some of `src`'s vertices: `index` refers to `src`'s vertices and is compacted here. Normals are
 * recomputed from the new triangles (the originals carry detail the coarser mesh no longer has) unless `keepNormals`.
 */
export function subsetMesh(src: MeshData, index: Uint32Array, groups: MeshGroup[], keepNormals = false): MeshData {
  const n = src.position.length / 3;
  const remap = new Int32Array(n).fill(-1);
  const local = new Uint32Array(index.length);
  let count = 0;
  for (let i = 0; i < index.length; i++) {
    const v = index[i];
    let r = remap[v];
    if (r < 0) r = remap[v] = count++;
    local[i] = r;
  }
  const vertices = new Uint32Array(count);
  for (let v = 0; v < n; v++) if (remap[v] >= 0) vertices[remap[v]] = v;
  const position = gather(src.position, vertices, 3);
  const normal = keepNormals && src.normal ? gather(src.normal, vertices, 3) : vertexNormals(position, local);
  return finishMesh(src, {
    position,
    normal,
    color: src.color ? gather(src.color, vertices, 4) : null,
    uv: src.uv ? gather(src.uv, vertices, 2) : null,
    weld: src.weld ? gather(src.weld, vertices, 1) : null,
    index: local,
    groups,
  });
}

type Arrays = Pick<MeshData, 'position' | 'normal' | 'color' | 'uv' | 'weld' | 'index' | 'groups'>;

/** MeshData of new arrays for `src`'s geometry: bounds, area, volume and counts recomputed. */
export function finishMesh(src: MeshData, a: Arrays): MeshData {
  const o = src.origin;
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const p = a.position;
  for (let i = 0; i < p.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = p[i + k];
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
  }
  for (let k = 0; k < 3; k++) {
    if (min[k] > max[k]) min[k] = max[k] = 0;
    min[k] += o[k];
    max[k] += o[k];
  }
  const { area, volume } = surfaceMetrics(a.position, a.index);
  const vertices = a.position.length / 3;
  const triangles = a.index.length / 3;
  return {
    geometryId: src.geometryId,
    name: src.name,
    origin: src.origin,
    fileNormals: src.fileNormals,
    ...a,
    min,
    max,
    area,
    volume,
    stats: { controlPoints: vertices, vertices, polygons: triangles, triangles, degenerate: 0, ngons: 0 },
    warnings: [],
  };
}

/** Rows `vertices` of an array with `k` values per vertex. */
export function gather<T extends Float32Array<ArrayBuffer> | Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>>(src: T, vertices: Uint32Array, k: number): T {
  const out = new (src.constructor as new (n: number) => T)(vertices.length * k);
  if (k === 1) {
    for (let r = 0; r < vertices.length; r++) out[r] = src[vertices[r]];
    return out;
  }
  for (let r = 0; r < vertices.length; r++) {
    const s = vertices[r] * k;
    const d = r * k;
    for (let j = 0; j < k; j++) out[d + j] = src[s + j];
  }
  return out;
}
