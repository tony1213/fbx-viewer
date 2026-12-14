import { Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { curvature, curvatureAt, curvatureValue, sampleSpacing } from '../src/core/analysis/curvature';
import { hasValue } from '../src/core/analysis/heat';
import { eachNeighbourhood, meanEdge, NB_STRIDE, sampleVertices, lowCorner } from '../src/core/analysis/neighbors';
import { bvhOf, merge, sphere } from './helpers/meshes';

const all = (n: number) => Uint32Array.from({ length: n }, (_, i) => i);

/** Normals of a sphere about the origin: outward, or inward with `inside`. */
function radial(position: Float32Array, inside = false): Float32Array {
  const n = new Float32Array(position.length);
  for (let i = 0; i < position.length; i += 3) {
    const l = Math.hypot(position[i], position[i + 1], position[i + 2]) * (inside ? -1 : 1);
    n[i] = position[i] / l;
    n[i + 1] = position[i + 1] / l;
    n[i + 2] = position[i + 2] / l;
  }
  return n;
}

/** A grid surface z = f(x, y) over [−h, h]², with its upward unit normals. */
function heightField(f: (x: number, y: number) => number, grad: (x: number, y: number) => [number, number], h: number, cells: number) {
  const pos: number[] = [];
  const nor: number[] = [];
  for (let j = 0; j <= cells; j++) {
    for (let i = 0; i <= cells; i++) {
      const x = -h + (2 * h * i) / cells;
      const y = -h + (2 * h * j) / cells;
      const [fx, fy] = grad(x, y);
      const l = Math.hypot(fx, fy, 1);
      pos.push(x, y, f(x, y));
      nor.push(-fx / l, -fy / l, 1 / l);
    }
  }
  const idx: number[] = [];
  const at = (i: number, j: number) => j * (cells + 1) + i;
  for (let j = 0; j < cells; j++) for (let i = 0; i < cells; i++) idx.push(at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j), at(i + 1, j + 1), at(i, j + 1));
  return { position: new Float32Array(pos), normal: new Float32Array(nor), index: new Uint32Array(idx), centre: at(cells / 2, cells / 2) };
}

/** Open cylinder of radius r around the y axis, outward normals. */
function cylinder(r: number, height: number, rings: number, segments: number) {
  const pos: number[] = [];
  const nor: number[] = [];
  for (let i = 0; i <= rings; i++) {
    for (let j = 0; j < segments; j++) {
      const a = (j / segments) * Math.PI * 2;
      pos.push(r * Math.cos(a), -height / 2 + (height * i) / rings, r * Math.sin(a));
      nor.push(Math.cos(a), 0, Math.sin(a));
    }
  }
  const idx: number[] = [];
  for (let i = 0; i < rings; i++) {
    for (let j = 0; j < segments; j++) {
      const a = i * segments + j;
      const b = i * segments + ((j + 1) % segments);
      idx.push(a, a + segments, b, b, a + segments, b + segments);
    }
  }
  return { position: new Float32Array(pos), normal: new Float32Array(nor), index: new Uint32Array(idx) };
}

describe('neighbourhoods', () => {
  it('pack every sample within the radius, whatever cell it is in', () => {
    const n = 4000;
    const position = new Float32Array(n * 3);
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 10 - 5;
    for (let i = 0; i < position.length; i++) position[i] = rnd();
    const normal = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) normal[i * 3 + 2] = 1;
    const r = 0.8;
    const queries = Uint32Array.from([0, 17, 999, 3999]);
    const found = new Map<number, number>();
    eachNeighbourhood(position, normal, queries, null, r, (q, nb, runs, nruns) => {
      const v = queries[q];
      let inside = 0;
      for (let i = 0; i < nruns; i++) {
        for (let k = runs[i * 2]; k < runs[i * 2 + 1]; k++) {
          const o = k * NB_STRIDE;
          if (Math.hypot(nb[o] - position[v * 3], nb[o + 1] - position[v * 3 + 1], nb[o + 2] - position[v * 3 + 2]) <= r) inside++;
        }
      }
      found.set(v, inside);
    });
    for (const v of queries) {
      let brute = 0;
      for (let u = 0; u < n; u++) if (Math.hypot(position[u * 3] - position[v * 3], position[u * 3 + 1] - position[v * 3 + 1], position[u * 3 + 2] - position[v * 3 + 2]) <= r) brute++;
      expect(found.get(v)).toBe(brute);
    }
  });

  it('samples a dense mesh about once per cell and normal octant', () => {
    const ball = sphere(10, 96, 192);
    const normal = radial(ball.position);
    const s = sampleVertices(ball.position, normal, 2, lowCorner(ball.position));
    expect(s.length).toBeGreaterThan(200);
    expect(s.length).toBeLessThan(ball.position.length / 3 / 4);
    expect(meanEdge(ball.position, ball.index)).toBeGreaterThan(0.1);
  });
});

describe('curvature', () => {
  it('a ball of radius 10 curves by 1/10 both ways, at any neighbourhood size', () => {
    const ball = sphere(10, 96, 192);
    const normal = radial(ball.position);
    const n = ball.position.length / 3;
    for (const radius of [1, 3]) {
      const k = curvature(ball.position, normal, all(n), { radius, edge: Infinity });
      let worst = 0;
      for (let i = 0; i < k.length; i++) worst = Math.max(worst, Math.abs(k[i] - 0.1));
      expect(worst, `radius ${radius}`).toBeLessThan(0.002);
    }
    // a large neighbourhood from samples only
    const radius = 6;
    const k = curvature(ball.position, normal, all(n), { radius, edge: meanEdge(ball.position, ball.index) / 4 });
    for (let i = 0; i < k.length; i++) expect(Math.abs(k[i] - 0.1)).toBeLessThan(0.005);
  });

  it('seen from inside (normals inward) the ball is a hollow: −1/10', () => {
    const ball = sphere(10, 64, 128, true);
    const k = curvature(ball.position, radial(ball.position, true), all(ball.position.length / 3), { radius: 2, edge: Infinity });
    for (let i = 0; i < k.length; i++) expect(Math.abs(k[i] + 0.1)).toBeLessThan(0.002);
  });

  it('each wall of a thin hollow ball keeps its own curvature', () => {
    const outer = sphere(10, 96, 192);
    const inner = sphere(9.5, 96, 192, true);
    const shell = merge(outer, inner);
    const normal = new Float32Array(shell.position.length);
    normal.set(radial(outer.position));
    normal.set(radial(inner.position, true), outer.position.length);
    const n = shell.position.length / 3;
    const k = curvature(shell.position, normal, all(n), { radius: 2, edge: Infinity });
    const split = outer.position.length / 3;
    for (let v = 0; v < n; v++) {
      const want = v < split ? 0.1 : -1 / 9.5;
      expect(Math.abs(k[v * 2] - want)).toBeLessThan(0.003);
      expect(Math.abs(k[v * 2 + 1] - want)).toBeLessThan(0.003);
    }
  });

  it('a cylinder of radius 5 curves by 1/5 around and not along', () => {
    const c = cylinder(5, 40, 80, 160);
    const n = c.position.length / 3;
    const mid = Uint32Array.from({ length: 160 }, (_, j) => 40 * 160 + j);
    const k = curvature(c.position, c.normal, mid, { radius: 2, edge: Infinity });
    for (let q = 0; q < mid.length; q++) {
      expect(k[q * 2]).toBeCloseTo(0.2, 3);
      expect(Math.abs(k[q * 2 + 1])).toBeLessThan(1e-3);
      expect(curvatureValue(k[q * 2], k[q * 2 + 1], 'mean')).toBeCloseTo(0.1, 3);
      expect(curvatureValue(k[q * 2], k[q * 2 + 1], 'max')).toBeCloseTo(0.2, 3);
    }
    expect(n).toBeGreaterThan(0);
  });

  it('a saddle bends both ways (mean 0), a plane not at all', () => {
    const a = 0.2;
    const saddle = heightField(
      (x, y) => (a * (x * x - y * y)) / 2,
      (x, y) => [a * x, -a * y],
      3,
      120,
    );
    const [k1, k2] = curvature(saddle.position, saddle.normal, Uint32Array.of(saddle.centre), { radius: 0.5, edge: Infinity });
    // a surface z = f bulges up along its upward normals where f curves down: here k = ∓a
    expect(k1).toBeCloseTo(a, 2);
    expect(k2).toBeCloseTo(-a, 2);
    expect(curvatureValue(k1, k2, 'mean')).toBeCloseTo(0, 3);
    const plane = heightField(
      () => 1,
      () => [0, 0],
      3,
      60,
    );
    const p = curvature(plane.position, plane.normal, Uint32Array.of(plane.centre), { radius: 0.5, edge: Infinity });
    expect(Math.abs(p[0]) + Math.abs(p[1])).toBeLessThan(1e-6);
  });

  it('too few neighbours: no value; the hover read-out matches the per-vertex one', () => {
    const tri = { position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), index: new Uint32Array([0, 1, 2]) };
    const k = curvature(tri.position, new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), all(3), { radius: 0.5, edge: Infinity });
    expect(Array.from(k).some(hasValue)).toBe(false);

    const ball = sphere(10, 96, 192);
    const normal = radial(ball.position);
    const bvh = bvhOf(ball);
    const v = 2000;
    const p = new Vector3().fromArray(ball.position, v * 3);
    const at = curvatureAt(bvh, ball.position, normal, ball.index, p, new Vector3().fromArray(normal, v * 3), 2);
    const [k1, k2] = curvature(ball.position, normal, Uint32Array.of(v), { radius: 2, edge: Infinity });
    expect(at).not.toBeNull();
    expect(at![0]).toBeCloseTo(k1, 4);
    expect(at![1]).toBeCloseTo(k2, 4);
  });

  it('a coarse mesh is fitted at a larger radius instead, per vertex and at the hover', () => {
    // edges about 1.3 long: within 0.5 of a vertex there is nothing but itself
    const ball = sphere(10, 24, 48);
    const normal = radial(ball.position);
    const n = ball.position.length / 3;
    const report = { wider: 0, widest: 0 };
    const k = curvature(ball.position, normal, all(n), { radius: 0.5, edge: Infinity }, undefined, report);
    for (let i = 0; i < k.length; i++) expect(Math.abs(k[i] - 0.1)).toBeLessThan(0.01);
    // all but the crowded rows at the poles
    expect(report.wider).toBeGreaterThan(n * 0.8);
    expect(report.wider).toBeLessThan(n);
    expect(report.widest).toBeGreaterThan(1);
    expect(report.widest).toBeLessThanOrEqual(4);
    const v = 300;
    const at = curvatureAt(bvhOf(ball), ball.position, normal, ball.index, new Vector3().fromArray(ball.position, v * 3), new Vector3().fromArray(normal, v * 3), 0.5);
    expect(at).not.toBeNull();
    expect(Math.abs(at![0] - 0.1)).toBeLessThan(0.01);
  });

  it('samples large neighbourhoods only where that thins the mesh out', () => {
    expect(sampleSpacing(6, 0.1)).toBeCloseTo(1.2);
    expect(sampleSpacing(1, 0.164)).toBe(0);
    expect(sampleSpacing(2, 0.164)).toBeCloseTo(0.4);
  });
});
