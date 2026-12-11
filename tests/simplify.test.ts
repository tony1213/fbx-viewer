import { describe, expect, it } from 'vitest';
import { subsetMesh } from '../src/core/edit/mesh';
import { simplifyMesh, type SimplifyOptions } from '../src/core/edit/simplify';
import { borderEdges, meshData, signedVolume, sphere, vec } from './helpers/meshes';

const opts = (targetTriangles: number, more: Partial<SimplifyOptions> = {}): SimplifyOptions => ({ targetTriangles, keepColors: false, lockBorder: false, ...more });

/** Largest distance of the result's vertices from the sphere surface. */
function radialError(position: Float32Array, index: Uint32Array, r: number): number {
  let worst = 0;
  for (let i = 0; i < index.length; i++) worst = Math.max(worst, Math.abs(vec(position, index[i]).length() - r));
  return worst;
}

/** Deepest point of the triangles below the sphere surface (sampled at centroids and edge midpoints). */
function sag(position: Float32Array, index: Uint32Array, r: number): number {
  let worst = 0;
  for (let t = 0; t < index.length; t += 3) {
    const [a, b, c] = [vec(position, index[t]), vec(position, index[t + 1]), vec(position, index[t + 2])];
    for (const p of [a.clone().add(b).add(c).divideScalar(3), a.clone().add(b).multiplyScalar(0.5), b.clone().add(c).multiplyScalar(0.5), c.clone().add(a).multiplyScalar(0.5)]) {
      worst = Math.max(worst, r - p.length());
    }
  }
  return worst;
}

describe('simplify', () => {
  it('a sphere in one piece: about the target, still closed, close to the surface', async () => {
    const s = sphere(10, 96, 192); // 36,480 triangles
    const m = meshData(s);
    const r = await simplifyMesh(m, opts(3000));
    const tris = r.index.length / 3;
    expect(tris).toBeLessThanOrEqual(3000);
    expect(tris).toBeGreaterThan(2700);
    expect(borderEdges(r.index)).toBe(0);
    expect(r.groups).toEqual([{ start: 0, count: r.index.length, material: 0 }]);
    // the vertices are the sphere's own: on the surface; the error measures how far the facets cut inside
    expect(radialError(s.position, r.index, 10)).toBeLessThan(1e-4);
    expect(r.error).toBeGreaterThan(0);
    expect(r.error).toBeLessThan(0.2);
    const out = subsetMesh(m, r.index, r.groups);
    expect(out.stats.triangles).toBe(tris);
    expect(signedVolume({ position: out.position, index: out.index }) / ((4 / 3) * Math.PI * 1000)).toBeGreaterThan(0.98);
    // normals recomputed from the coarse triangles, unit length and outward
    for (let v = 0; v < out.stats.vertices; v += 97) {
      const n = vec(out.normal!, v);
      expect(n.length()).toBeCloseTo(1, 4);
      expect(n.dot(vec(out.position, v).normalize())).toBeGreaterThan(0.95);
    }
  });

  it('in slabs with locked seams and a final pass: the same result quality, no cracks', async () => {
    const s = sphere(10, 128, 256); // 65,024 triangles → 7 slabs
    const m = meshData(s);
    let chunks = 0;
    const seen: number[] = [];
    const r = await simplifyMesh(
      m,
      opts(2000, { chunkTriangles: 10_000 }),
      async (c) => {
        chunks++;
        seen.push(c.index.length / 3);
        const { simplifyChunk } = await import('../src/core/edit/simplify');
        return simplifyChunk(c);
      },
      3,
    );
    // 7 slabs, then one pass over the joined slabs
    expect(chunks).toBe(8);
    expect(seen.slice(0, 7).reduce((a, b) => a + b, 0)).toBe(65_024);
    const tris = r.index.length / 3;
    expect(tris).toBeLessThanOrEqual(2000);
    expect(tris).toBeGreaterThan(1800);
    expect(borderEdges(r.index)).toBe(0);
    const one = await simplifyMesh(m, opts(2000));
    // the reported error adds up both passes; the actual deviation is about that of a single pass
    expect(r.error).toBeLessThan(one.error * 2);
    expect(sag(s.position, r.index, 10)).toBeLessThan(sag(s.position, one.index, 10) * 1.3);
  });

  it('keeps split vertices (UV seams) together across slabs through the weld', async () => {
    // the sphere's vertices on the meridian x > 0, z = 0 get a twin for the triangles on one side
    const s = sphere(10, 64, 128);
    const n = s.position.length / 3;
    const twin = new Map<number, number>();
    const pos = Array.from(s.position);
    const weld: number[] = Array.from({ length: n }, (_, i) => i);
    const onSeam = (v: number) => Math.abs(s.position[v * 3 + 2]) < 1e-6 && s.position[v * 3] > 1e-6;
    const index = new Uint32Array(s.index);
    for (let t = 0; t < index.length; t += 3) {
      // triangles on the z < 0 side of the seam use the twins
      const cz = (s.position[index[t] * 3 + 2] + s.position[index[t + 1] * 3 + 2] + s.position[index[t + 2] * 3 + 2]) / 3;
      const cx = (s.position[index[t] * 3] + s.position[index[t + 1] * 3] + s.position[index[t + 2] * 3]) / 3;
      if (cz >= 0 || cx <= 0) continue;
      for (let j = 0; j < 3; j++) {
        const v = index[t + j];
        if (!onSeam(v)) continue;
        if (!twin.has(v)) {
          twin.set(v, pos.length / 3);
          pos.push(s.position[v * 3], s.position[v * 3 + 1], s.position[v * 3 + 2]);
          weld.push(v);
        }
        index[t + j] = twin.get(v)!;
      }
    }
    expect(twin.size).toBeGreaterThan(30);
    const position = new Float32Array(pos);
    const w = Uint32Array.from(weld);
    // open along the seam without the weld, closed with it
    expect(borderEdges(index)).toBeGreaterThan(0);
    expect(borderEdges(index, w)).toBe(0);
    const m = meshData({ position, index }, { weld: w });
    const r = await simplifyMesh(m, opts(1500, { chunkTriangles: 4000 }), undefined, 2);
    expect(r.index.length / 3).toBeLessThanOrEqual(1500);
    expect(borderEdges(r.index, w)).toBe(0);
    const out = subsetMesh(m, r.index, r.groups);
    expect(borderEdges(out.index, out.weld)).toBe(0);
  });

  it('material groups keep their triangles and their shared edge', async () => {
    // north half material 0, south half material 1 (sharing the equator vertices)
    const s = sphere(10, 64, 128);
    const north: number[] = [];
    const south: number[] = [];
    for (let t = 0; t < s.index.length; t += 3) {
      const cy = s.position[s.index[t] * 3 + 1] + s.position[s.index[t + 1] * 3 + 1] + s.position[s.index[t + 2] * 3 + 1];
      (cy > 0 ? north : south).push(s.index[t], s.index[t + 1], s.index[t + 2]);
    }
    const index = Uint32Array.from([...north, ...south]);
    const m = meshData(
      { position: s.position, index },
      {
        groups: [
          { start: 0, count: north.length, material: 3 },
          { start: north.length, count: south.length, material: 5 },
        ],
      },
    );
    const r = await simplifyMesh(m, opts(1200, { chunkTriangles: 3000 }), undefined, 4);
    expect(r.groups.map((g) => g.material)).toEqual([3, 5]);
    expect(r.groups[0].count + r.groups[1].count).toBe(r.index.length);
    expect(Math.abs(r.groups[0].count - r.groups[1].count) / 3).toBeLessThan(60);
    for (const g of r.groups) {
      const sign = g.material === 3 ? 1 : -1;
      for (let i = g.start; i < g.start + g.count; i += 3) {
        const cy = vec(s.position, r.index[i]).y + vec(s.position, r.index[i + 1]).y + vec(s.position, r.index[i + 2]).y;
        expect(cy * sign).toBeGreaterThan(0);
      }
    }
    expect(borderEdges(r.index)).toBe(0);
  });

  it('LockBorder keeps an open rim exactly; colours can steer it', async () => {
    // the northern cap of a sphere: an open dome
    const s = sphere(10, 64, 128);
    const keep: number[] = [];
    for (let t = 0; t < s.index.length; t += 3) {
      if (Math.min(s.position[s.index[t] * 3 + 1], s.position[s.index[t + 1] * 3 + 1], s.position[s.index[t + 2] * 3 + 1]) >= -1e-6) keep.push(s.index[t], s.index[t + 1], s.index[t + 2]);
    }
    const index = Uint32Array.from(keep);
    const rim = borderEdges(index);
    expect(rim).toBe(128);
    const n = s.position.length / 3;
    const color = new Uint16Array(n * 4);
    for (let v = 0; v < n; v++) color.set([s.position[v * 3] > 0 ? 65535 : 0, 20000, 20000, 65535], v * 4);
    const m = meshData({ position: s.position, index }, { color });
    const locked = await simplifyMesh(m, opts(800, { lockBorder: true, keepColors: true }));
    expect(borderEdges(locked.index)).toBe(rim);
    const free = await simplifyMesh(m, opts(800));
    expect(borderEdges(free.index)).toBeLessThan(rim);
  });
});
