import { BufferAttribute, BufferGeometry, Vector3 } from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import type { MeshData } from '../../src/core/fbx/geometry';
import { finishMesh } from '../../src/core/edit/mesh';

export interface Soup {
  position: Float32Array;
  index: Uint32Array;
}

/** Welded UV sphere (one vertex per pole, no seam), wound outward (inward when `inside`). */
export function sphere(r: number, rings = 96, segments = 192, inside = false): { position: Float32Array; index: Uint32Array } {
  const pos: number[] = [0, r, 0];
  for (let i = 1; i < rings; i++) {
    const th = (i / rings) * Math.PI;
    for (let j = 0; j < segments; j++) {
      const ph = (j / segments) * Math.PI * 2;
      pos.push(r * Math.sin(th) * Math.cos(ph), r * Math.cos(th), r * Math.sin(th) * Math.sin(ph));
    }
  }
  pos.push(0, -r, 0);
  const bottom = pos.length / 3 - 1;
  const at = (i: number, j: number) => (i === 0 ? 0 : i === rings ? bottom : 1 + (i - 1) * segments + (j % segments));
  const idx: number[] = [];
  const tri = (a: number, b: number, c: number) => (inside ? idx.push(a, c, b) : idx.push(a, b, c));
  for (let i = 0; i < rings; i++) {
    for (let j = 0; j < segments; j++) {
      const [a, b, c, d] = [at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)];
      if (i > 0) tri(a, d, b);
      if (i < rings - 1) tri(b, d, c);
    }
  }
  return { position: new Float32Array(pos), index: new Uint32Array(idx) };
}

export function signedVolume(m: { position: Float32Array; index: Uint32Array }): number {
  const v = (i: number) => new Vector3().fromArray(m.position, m.index[i] * 3);
  let sum = 0;
  for (let t = 0; t < m.index.length; t += 3) sum += v(t).dot(v(t + 1).cross(v(t + 2)));
  return sum / 6;
}

export function merge(...parts: { position: Float32Array; index: Uint32Array }[]) {
  const position = new Float32Array(parts.reduce((s, p) => s + p.position.length, 0));
  const index = new Uint32Array(parts.reduce((s, p) => s + p.index.length, 0));
  let pv = 0;
  let pi = 0;
  for (const p of parts) {
    position.set(p.position, pv);
    for (let i = 0; i < p.index.length; i++) index[pi + i] = p.index[i] + pv / 3;
    pv += p.position.length;
    pi += p.index.length;
  }
  return { position, index };
}

export function bvhOf(m: { position: Float32Array; index: Uint32Array }) {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(m.position, 3));
  g.setIndex(new BufferAttribute(m.index, 1));
  return new MeshBVH(g, { indirect: true });
}

/** Edges of the mesh used by exactly one triangle (vertices identified through `weld` when given). */
export function borderEdges(index: ArrayLike<number>, weld: ArrayLike<number> | null = null): number {
  const id = (v: number) => (weld ? weld[v] : v);
  const uses = new Map<string, number>();
  for (let t = 0; t < index.length; t += 3) {
    for (let j = 0; j < 3; j++) {
      const a = id(index[t + j]);
      const b = id(index[t + ((j + 1) % 3)]);
      const key = a < b ? `${a},${b}` : `${b},${a}`;
      uses.set(key, (uses.get(key) ?? 0) + 1);
    }
  }
  let n = 0;
  for (const u of uses.values()) if (u === 1) n++;
  return n;
}

/** A MeshData around plain arrays (origin at 0, one material group unless given). */
export function meshData(m: Soup, extra: Partial<MeshData> = {}): MeshData {
  const base = {
    geometryId: '1',
    name: 'test',
    origin: [0, 0, 0],
    fileNormals: false,
  } as unknown as MeshData;
  return finishMesh(base, {
    position: m.position as Float32Array<ArrayBuffer>,
    index: m.index as Uint32Array<ArrayBuffer>,
    normal: null,
    color: null,
    uv: null,
    weld: null,
    groups: [{ start: 0, count: m.index.length, material: 0 }],
    ...extra,
  });
}

export const vec = (a: ArrayLike<number>, i: number) => new Vector3(a[i * 3], a[i * 3 + 1], a[i * 3 + 2]);
