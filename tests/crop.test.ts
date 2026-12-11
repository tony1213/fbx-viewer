import { describe, expect, it } from 'vitest';
import { cropMesh } from '../src/core/edit/crop';
import { borderEdges, meshData, merge, signedVolume, sphere, vec } from './helpers/meshes';
import { vertexNormals } from '../src/core/fbx/geometry';

const capVolume = (r: number, h: number) => (Math.PI * h * h * (3 * r - h)) / 3;

describe('crop', () => {
  it('cuts a sphere above y = 2 and closes it: a spherical cap', () => {
    const s = sphere(10, 96, 192);
    const m = meshData(s, { normal: vertexNormals(s.position, s.index) });
    const r = cropMesh(m, { normal: [0, 1, 0], constant: -2 }, true)!;
    expect(r.capped).toBe(1);
    expect(r.open).toBe(0);
    expect(r.removed).toBeGreaterThan(10_000);
    const out = r.data;
    expect(borderEdges(out.index, out.weld)).toBe(0);
    // the cap vertices are copies (their own normal), welded to the cut
    expect(borderEdges(out.index)).toBeGreaterThan(0);
    expect(signedVolume({ position: out.position, index: out.index }) / capVolume(10, 8)).toBeCloseTo(1, 2);
    expect(out.min[1]).toBeCloseTo(2, 5);
    expect(out.max[1]).toBeCloseTo(10, 5);
    let capNormals = 0;
    for (let v = 0; v < out.stats.vertices; v++) {
      expect(out.position[v * 3 + 1]).toBeGreaterThan(2 - 1e-5);
      if (vec(out.normal!, v).y < -0.999) capNormals++;
    }
    expect(capNormals).toBeGreaterThan(100);
    expect(out.groups).toEqual([{ start: 0, count: out.index.length, material: 0 }]);
  });

  it('leaves the cut open without a cap', () => {
    const s = sphere(10, 96, 192);
    const r = cropMesh(meshData(s), { normal: [0, 1, 0], constant: -2 }, false)!;
    expect(r.capped).toBe(0);
    // the ring crosses two triangles per column of the 192
    expect(borderEdges(r.data.index)).toBe(384);
  });

  it('a cut through vertices on the plane reuses them', () => {
    // z = 0 runs exactly through the vertices of two meridians
    const s = sphere(10, 48, 96);
    const r = cropMesh(meshData(s), { normal: [0, 0, 1], constant: 0 }, true)!;
    expect(r.capped).toBe(1);
    expect(borderEdges(r.data.index, r.data.weld)).toBe(0);
    expect(signedVolume({ position: r.data.position, index: r.data.index }) / ((2 / 3) * Math.PI * 1000)).toBeCloseTo(1, 1);
    // a vertex exactly on the plane is used as it is: it appears twice (itself and its cap copy), not once more
    const key = (a: ArrayLike<number>, v: number) => `${a[v * 3]},${a[v * 3 + 1]},${a[v * 3 + 2]}`;
    const copies = new Map<string, number>();
    for (let v = 0; v < r.data.stats.vertices; v++) copies.set(key(r.data.position, v), (copies.get(key(r.data.position, v)) ?? 0) + 1);
    let onPlane = 0;
    for (let v = 0; v < s.position.length / 3; v++) {
      if (s.position[v * 3 + 2] !== 0) continue;
      onPlane++;
      expect(copies.get(key(s.position, v))).toBe(2);
    }
    expect(onPlane).toBe(49);
  });

  it('a hollow shell gets a ring-shaped cap (outline with a hole)', () => {
    const m = merge(sphere(10, 64, 128), sphere(8, 64, 128, true));
    const r = cropMesh(meshData(m), { normal: [1, 0, 0], constant: -1 }, true)!;
    expect(r.capped).toBe(1);
    expect(borderEdges(r.data.index, r.data.weld)).toBe(0);
    const expected = capVolume(10, 9) - capVolume(8, 7);
    expect(signedVolume({ position: r.data.position, index: r.data.index }) / expected).toBeCloseTo(1, 1);
  });

  it('interpolates colours and keeps split vertices welded', () => {
    const s = sphere(10, 32, 64);
    const n = s.position.length / 3;
    const color = new Uint16Array(n * 4);
    for (let v = 0; v < n; v++) color.set([s.position[v * 3 + 1] > 0 ? 65535 : 0, 0, 0, 65535], v * 4);
    const r = cropMesh(meshData(s, { color }), { normal: [0, 1, 0], constant: 0.5 }, true)!;
    // cut vertices on y = −0.5 sit between a red and a black vertex
    let between = 0;
    for (let v = 0; v < r.data.stats.vertices; v++) {
      if (Math.abs(r.data.position[v * 3 + 1] + 0.5) < 1e-5) {
        const red = r.data.color![v * 4];
        if (red > 0 && red < 65535) between++;
      }
    }
    expect(between).toBeGreaterThan(64);
  });

  it('nothing to remove: null; everything removed: an empty mesh', () => {
    const s = sphere(10, 16, 32);
    expect(cropMesh(meshData(s), { normal: [0, 1, 0], constant: 11 }, true)).toBeNull();
    const r = cropMesh(meshData(s), { normal: [0, 1, 0], constant: -11 }, true)!;
    expect(r.data.stats.triangles).toBe(0);
    expect(r.data.groups).toEqual([]);
  });
});
