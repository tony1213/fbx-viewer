import { Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { deviation, signedDistance } from '../src/core/analysis/deviation';
import { despeckle, hasValue, heatStats, histogram, NO_VALUE, weightedQuantiles } from '../src/core/analysis/heat';
import { vertexAreas } from '../src/core/fbx/geometry';
import { thickness, thicknessAt } from '../src/core/analysis/thickness';
import { vertexNormals } from '../src/core/fbx/geometry';
import { bvhOf, merge, sphere } from './helpers/meshes';

describe('thickness', () => {
  // a hollow ball: outer surface wound outward, inner one wound inward (normals point away from the material)
  const shell = merge(sphere(1, 48, 96), sphere(0.8, 48, 96, true));
  const normal = vertexNormals(shell.position, shell.index);
  const bvh = bvhOf(shell);
  const opts = { near: 1e-5, far: 10 };

  it('is the wall of a hollow ball everywhere: 0.2', () => {
    const t = thickness(bvh, shell.position, normal, null, opts);
    const s = heatStats(t);
    expect(s.missing).toBe(0);
    expect(s.min).toBeGreaterThan(0.198);
    expect(s.max).toBeLessThan(0.2015);
  });

  it('only at the listed vertices', () => {
    const vertices = new Uint32Array([0, 5, shell.position.length / 3 - 1]);
    const t = thickness(bvh, shell.position, normal, vertices, opts);
    expect(t.length).toBe(3);
    for (const v of t) expect(v).toBeCloseTo(0.2, 2);
  });

  it('an open sheet has none; a solid ball is as thick as it is wide', () => {
    const disc = { position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), index: new Uint32Array([0, 1, 2]) };
    const t = thickness(bvhOf(disc), disc.position, vertexNormals(disc.position, disc.index), null, opts);
    expect(Array.from(t).every((v) => v === NO_VALUE)).toBe(true);
    const ball = sphere(1, 24, 48);
    const tb = thickness(bvhOf(ball), ball.position, vertexNormals(ball.position, ball.index), null, opts);
    expect(heatStats(tb).p50).toBeCloseTo(2, 1);
  });

  it('flipped normals: the first surface faces the ray, no value', () => {
    const t = thickness(bvh, shell.position, normal.map((v) => -v), null, { near: 1e-5, far: 0.5 });
    expect(heatStats(t).count).toBe(0);
  });

  it('at a point (hover)', () => {
    expect(thicknessAt(bvh, new Vector3(0, 0, 1), new Vector3(0, 0, 1), opts)).toBeCloseTo(0.2, 2);
    expect(thicknessAt(bvh, new Vector3(0, 0, 0.8), new Vector3(0, 0, -1), opts)).toBeCloseTo(0.2, 2);
    expect(thicknessAt(bvh, new Vector3(0, 0, 1), new Vector3(0, 0, -1), opts)).toBe(NO_VALUE);
  });
});

describe('thickness through clutter', () => {
  const opts = { near: 1e-5, far: 10 };
  // rays straight in from the outer sphere's poles: the readings depend on what lies inside the wall
  const at = (m: { position: Float32Array; index: Uint32Array }) => thicknessAt(bvhOf(m), new Vector3(0, 0, 1), new Vector3(0, 0, 1), opts);

  it('a sheet of two back-to-back faces inside the wall is no wall', () => {
    const wall = merge(sphere(1, 32, 64), sphere(0.8, 32, 64, true), sphere(0.9, 32, 64), sphere(0.9, 32, 64, true));
    expect(at(wall)).toBeCloseTo(0.2, 3);
  });

  it('a brief way out (a pore) is texture; a real gap ends the wall', () => {
    // material 1 → 0.95, air to 0.94, material again to 0.8: the gap is 20 % of the way so far
    expect(at(merge(sphere(1, 32, 64), sphere(0.95, 32, 64, true), sphere(0.94, 32, 64), sphere(0.8, 32, 64, true)))).toBeCloseTo(0.2, 3);
    // the same with 0.95 → 0.9 of air: two walls, the first one counts
    expect(at(merge(sphere(1, 32, 64), sphere(0.95, 32, 64, true), sphere(0.9, 32, 64), sphere(0.8, 32, 64, true)))).toBeCloseTo(0.05, 3);
  });
});

describe('despeckle', () => {
  // a 21 × 21 grid of vertices, two triangles per cell
  const N = 21;
  const index: number[] = [];
  for (let y = 0; y + 1 < N; y++)
    for (let x = 0; x + 1 < N; x++) {
      const v = y * N + x;
      index.push(v, v + 1, v + N, v + 1, v + N + 1, v + N);
    }
  const grid = new Uint32Array(index);
  const field = (f: (x: number, y: number) => number) => {
    const v = new Float32Array(N * N);
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) v[y * N + x] = f(x, y);
    return v;
  };

  it('replaces a lone spike and fills a lone gap', () => {
    const v = field(() => 6);
    v[5 * N + 5] = 0.5;
    v[10 * N + 12] = 30;
    v[15 * N + 15] = NO_VALUE;
    const r = despeckle(v, grid);
    expect(r.changed).toBe(3);
    expect(r.values[5 * N + 5]).toBe(6);
    expect(r.values[10 * N + 12]).toBe(6);
    expect(r.values[15 * N + 15]).toBe(6);
  });

  it('keeps a thin line, a step and gentle variation', () => {
    // one vertex wide: neighbours across it are thick, along it thin; a closed loop is kept whole
    const loop = field((x, y) => ((x === 5 || x === 15) && y >= 5 && y <= 15) || ((y === 5 || y === 15) && x >= 5 && x <= 15) ? 1 : 6);
    expect(despeckle(loop, grid).changed).toBe(0);
    // an open line can lose its free ends (one neighbour like them), nothing else
    const line = despeckle(
      field((x) => (x === 10 ? 1 : 6)),
      grid,
    );
    expect(line.changed).toBeLessThanOrEqual(2);
    for (let y = 1; y < N - 1; y++) expect(line.values[y * N + 10]).toBe(1);
    const step = field((x) => (x < 10 ? 2 : 6));
    expect(despeckle(step, grid).changed).toBe(0);
    const slope = field((x, y) => 4 + 0.1 * x + 0.05 * y);
    expect(despeckle(slope, grid).changed).toBe(0);
  });
});

describe('deviation', () => {
  const ref = sphere(1, 96, 192);
  const reference = { bvh: bvhOf(ref), position: ref.position, index: ref.index, normal: vertexNormals(ref.position, ref.index) };

  it('a larger sphere is outside by the difference, a smaller one inside', () => {
    const big = sphere(1.05, 24, 48);
    const out = heatStats(deviation(reference, big.position, 1));
    expect(out.min).toBeGreaterThan(0.0499);
    expect(out.max).toBeLessThan(0.0503);
    const small = sphere(0.95, 24, 48);
    const ins = heatStats(deviation(reference, small.position, 1));
    expect(ins.max).toBeLessThan(-0.0498);
    expect(ins.min).toBeGreaterThan(-0.0502);
    expect(ins.meanAbs).toBeCloseTo(0.05, 3);
  });

  it('without normals the face normal decides; beyond the reach no value', () => {
    const plain = { ...reference, normal: null };
    expect(signedDistance(plain, new Vector3(0, 1.2, 0), 1)).toBeCloseTo(0.2, 3);
    expect(signedDistance(plain, new Vector3(0, 0.5, 0), 1)).toBeCloseTo(-0.5, 3);
    expect(signedDistance(plain, new Vector3(0, 5, 0), 1)).toBe(NO_VALUE);
  });
});

describe('heat values', () => {
  it('statistics skip vertices without a value', () => {
    const v = new Float32Array([1, -3, NO_VALUE, 2, NaN]);
    const s = heatStats(v);
    expect(s).toMatchObject({ count: 3, missing: 2, min: -3, max: 2, p50: 1 });
    expect(s.mean).toBeCloseTo(0, 6);
    expect(s.meanAbs).toBeCloseTo(2, 6);
    expect(s.rms).toBeCloseTo(Math.sqrt(14 / 3), 6);
    expect(hasValue(NO_VALUE)).toBe(false);
    expect(Array.from(histogram(v, -4, 4, 4))).toEqual([1, 0, 1, 1]);
  });
});

describe('weights by area', () => {
  it('splits each triangle\'s area over its corners', () => {
    // a unit square in two triangles: area 1, the corners on the diagonal get both halves' thirds
    const a = vertexAreas(new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]), new Uint32Array([0, 1, 2, 0, 2, 3]));
    expect(Array.from(a).map((x) => +x.toFixed(4))).toEqual([0.3333, 0.1667, 0.3333, 0.1667]);
  });

  it('weighted quantiles follow the weight, not the count', () => {
    // nine light values at 1 and one heavy value at 10 (as heavy as the rest together)
    const values = new Float32Array([1, 1, 1, 1, 1, 1, 1, 1, 1, 10, NO_VALUE]);
    const weights = new Float32Array([1, 1, 1, 1, 1, 1, 1, 1, 1, 9, 100]);
    const [p25, p75] = weightedQuantiles(values, weights, [0.25, 0.75]);
    expect(p25).toBe(1);
    expect(p75).toBe(10);
    expect(weightedQuantiles(new Float32Array([-3, 2]), new Float32Array([1, 1]), [0.9], true)).toEqual([3]);
  });
});
