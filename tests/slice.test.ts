import { BufferAttribute, BufferGeometry, Plane, Vector3 } from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { describe, expect, it } from 'vitest';
import { slice, sliceMetrics, smoothNormal, tapePath, tapePlane, triangleNormal } from '../src/core/analysis/slice';

/** Welded UV sphere (one vertex per pole, no seam), wound outward (inward when `inside`). */
function sphere(r: number, rings = 96, segments = 192, inside = false): { position: Float32Array; index: Uint32Array } {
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

function signedVolume(m: { position: Float32Array; index: Uint32Array }): number {
  const v = (i: number) => new Vector3().fromArray(m.position, m.index[i] * 3);
  let sum = 0;
  for (let t = 0; t < m.index.length; t += 3) sum += v(t).dot(v(t + 1).cross(v(t + 2)));
  return sum / 6;
}

function merge(...parts: { position: Float32Array; index: Uint32Array }[]) {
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

function bvhOf(m: { position: Float32Array; index: Uint32Array }) {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(m.position, 3));
  g.setIndex(new BufferAttribute(m.index, 1));
  return new MeshBVH(g, { indirect: true });
}

describe('plane slices', () => {
  it('a sphere cut through its centre, along its vertices: circle perimeter and disc area', () => {
    const m = sphere(10);
    expect(signedVolume(m) / ((4 / 3) * Math.PI * 1000)).toBeCloseTo(1, 2);
    // z = 0 runs exactly through the vertices of two meridians: zero-length pieces must still join up
    const plane = new Plane(new Vector3(0, 0, 1), 0);
    const s = slice(bvhOf(m), m.position, m.index, plane);
    const r = sliceMetrics(s, plane.normal);
    expect(r.closed).toBe(true);
    expect(r.loops).toBe(1);
    expect(r.perimeter).toBeCloseTo(2 * Math.PI * 10, 0);
    expect(r.area / (Math.PI * 100)).toBeCloseTo(1, 2);
  });

  it('a hollow shell: the cross-section is the ring between the walls', () => {
    const m = merge(sphere(10), sphere(8, 96, 192, true));
    const plane = new Plane(new Vector3(1, 1, 0).normalize(), -1);
    const s = slice(bvhOf(m), m.position, m.index, plane);
    const r = sliceMetrics(s, plane.normal);
    const d = 1; // plane distance from the centre
    const expected = Math.PI * (100 - d * d) - Math.PI * (64 - d * d);
    expect(r.loops).toBe(2);
    expect(r.closed).toBe(true);
    expect(r.area / expected).toBeCloseTo(1, 2);
  });

  it('an open surface gives open cut lines', () => {
    const m = sphere(10);
    // drop the lower half: a dome
    const keep: number[] = [];
    for (let t = 0; t < m.index.length; t += 3) if (m.position[m.index[t] * 3 + 1] > -1e-6 && m.position[m.index[t + 1] * 3 + 1] > -1e-6 && m.position[m.index[t + 2] * 3 + 1] > -1e-6) keep.push(m.index[t], m.index[t + 1], m.index[t + 2]);
    const dome = { position: m.position, index: new Uint32Array(keep) };
    const plane = new Plane(new Vector3(0, 0, 1), 0);
    const r = sliceMetrics(slice(bvhOf(dome), dome.position, dome.index, plane), plane.normal);
    expect(r.closed).toBe(false);
    expect(r.perimeter).toBeCloseTo(Math.PI * 10, 0);
  });

  it('the tape path between two points on a sphere follows the great circle', () => {
    const m = sphere(10, 128, 256);
    const bvh = bvhOf(m);
    // not on vertices: a picked point lies inside a triangle
    const a = new Vector3(10, 0.31, 0.17);
    const b = new Vector3(0.23, 10, 0).applyAxisAngle(new Vector3(1, 0, 0), 0.3);
    const triAt = (p: Vector3) => {
      const hit = bvh.closestPointToPoint(p);
      return { point: hit!.point, tri: hit!.faceIndex };
    };
    const ha = triAt(a);
    const hb = triAt(b);
    const plane = tapePlane(ha.point, ha.point.clone().normalize(), hb.point, hb.point.clone().normalize())!;
    const s = slice(bvh, m.position, m.index, plane);
    const path = tapePath(s, plane.normal, ha.point, ha.tri, hb.point, hb.tri, ha.point.clone().normalize(), ha.point.distanceTo(hb.point) * 0.35)!;
    expect(path).not.toBeNull();
    const arc = 10 * ha.point.angleTo(hb.point);
    expect(path.length / arc).toBeCloseTo(1, 2);
    expect(path.bridges).toBe(0);
    expect(path.path[0].distanceTo(ha.point)).toBe(0);
  });

  it('the tape spans a slot cut through a shell, never a shortcut through the wall', () => {
    // a hollow ball (outer and inner wall) with a slot through both walls around y ≈ 0
    const cutSlot = (mesh: { position: Float32Array; index: Uint32Array }) => {
      const keep: number[] = [];
      for (let t = 0; t < mesh.index.length; t += 3) {
        const ys = [0, 1, 2].map((k) => mesh.position[mesh.index[t + k] * 3 + 1]);
        if (ys.every((y) => Math.abs(y) > 0.4)) keep.push(mesh.index[t], mesh.index[t + 1], mesh.index[t + 2]);
      }
      return { position: mesh.position, index: new Uint32Array(keep) };
    };
    const m = merge(cutSlot(sphere(10, 128, 256)), cutSlot(sphere(9, 128, 256, true)));
    const bvh = bvhOf(m);
    const pickAt = (p: Vector3) => {
      const hit = bvh.closestPointToPoint(p)!;
      return { point: hit.point, tri: hit.faceIndex };
    };
    const a = pickAt(new Vector3(0.21, 6, 8).normalize().multiplyScalar(10));
    const b = pickAt(new Vector3(0.13, -6, 8).normalize().multiplyScalar(10));
    const plane = tapePlane(a.point, a.point.clone().normalize(), b.point, b.point.clone().normalize())!;
    const s = slice(bvh, m.position, m.index, plane);
    const path = tapePath(s, plane.normal, a.point, a.tri, b.point, b.tri, a.point.clone().normalize(), a.point.distanceTo(b.point) * 0.35)!;
    expect(path).not.toBeNull();
    expect(path.bridges).toBe(1);
    // the slot is about 0.8 wide: spanned at the outer wall, so the length is the outer arc
    expect(path.bridgeLength).toBeGreaterThan(0.7);
    expect(path.bridgeLength).toBeLessThan(1.2);
    const arc = 10 * a.point.angleTo(b.point);
    expect(path.length / arc).toBeCloseTo(1, 2);
    // every point stays on the outer wall
    for (const p of path.path) expect(p.length()).toBeGreaterThan(9.9);
  });

  it('smoothed normals ignore the opposite wall of a thin shell', () => {
    const m = merge(sphere(10), sphere(9.5, 96, 192, true));
    const bvh = bvhOf(m);
    const p = new Vector3(10, 0.2, 0.1).normalize().multiplyScalar(10);
    const hit = bvh.closestPointToPoint(p)!;
    const ref = triangleNormal(m.position, m.index, hit.faceIndex);
    const n = smoothNormal(bvh, m.position, m.index, hit.point, 2, ref);
    // the outer sphere's normal there points away from the centre
    expect(n.dot(hit.point.clone().normalize())).toBeGreaterThan(0.99);
  });

  it('cut lines of a mesh with split vertices close up through the weld', () => {
    // a cube whose faces have their own vertices (as with per-face normals or UVs)
    const corners = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [i & 1, (i >> 1) & 1, (i >> 2) & 1]);
    const faces = [
      [0, 2, 3, 1],
      [4, 5, 7, 6],
      [0, 1, 5, 4],
      [2, 6, 7, 3],
      [0, 4, 6, 2],
      [1, 3, 7, 5],
    ];
    const pos: number[] = [];
    const idx: number[] = [];
    const weld: number[] = [];
    for (const f of faces) {
      const base = pos.length / 3;
      for (const c of f) {
        pos.push(...corners[c]);
        weld.push(c);
      }
      idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
    const m = { position: new Float32Array(pos), index: new Uint32Array(idx) };
    expect(signedVolume(m)).toBeCloseTo(1, 6);
    const plane = new Plane(new Vector3(0, 1, 0), -0.3);
    const bvh = bvhOf(m);
    const apart = sliceMetrics(slice(bvh, m.position, m.index, plane), plane.normal);
    expect(apart.closed).toBe(false);
    const welded = sliceMetrics(slice(bvh, m.position, m.index, plane, Uint32Array.from(weld)), plane.normal);
    expect(welded.closed).toBe(true);
    expect(welded.loops).toBe(1);
    expect(welded.perimeter).toBeCloseTo(4, 6);
    expect(welded.area).toBeCloseTo(1, 6);
  });
});
