import { describe, expect, it } from 'vitest';
import { importFbx } from '../src/core/fbx/import';
import { cubeMesh, sceneFile, type TestMesh } from './helpers/fbx-writer';

const one = async (mesh: TestMesh, props?: Record<string, number | number[]>) => {
  const r = await importFbx(sceneFile({ models: [{ name: 'M', mesh, props }] }));
  expect(r.meshes.length).toBe(1);
  return r.meshes[0];
};

/** Triangles as sorted lists of absolute vertex positions (order-independent comparison). */
function triangles(m: Awaited<ReturnType<typeof one>>): number[][][] {
  const out: number[][][] = [];
  for (let t = 0; t < m.index.length; t += 3) {
    const tri: number[][] = [];
    for (let j = 0; j < 3; j++) {
      const i = m.index[t + j] * 3;
      tri.push([m.position[i] + m.origin[0], m.position[i + 1] + m.origin[1], m.position[i + 2] + m.origin[2]].map((v) => Math.round(v * 1e6) / 1e6));
    }
    out.push(tri);
  }
  return out;
}

/** Normal of triangle t from the index buffer (unnormalized). */
function faceNormal(m: Awaited<ReturnType<typeof one>>, t: number): number[] {
  const p = (j: number) => {
    const i = m.index[t * 3 + j] * 3;
    return [m.position[i], m.position[i + 1], m.position[i + 2]];
  };
  const [a, b, c] = [p(0), p(1), p(2)];
  const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  return [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
}

describe('geometry', () => {
  it('unit cube: 12 outward triangles, area 6, volume 1, computed normals', async () => {
    const m = await one(cubeMesh());
    expect(m.stats).toMatchObject({ controlPoints: 8, vertices: 8, polygons: 6, triangles: 12, degenerate: 0, ngons: 0 });
    expect(m.area).toBeCloseTo(6, 9);
    expect(m.volume).toBeCloseTo(1, 9);
    expect(m.min).toEqual([0, 0, 0]);
    expect(m.max).toEqual([1, 1, 1]);
    expect(m.origin).toEqual([0.5, 0.5, 0.5]);
    expect(m.fileNormals).toBe(false);
    // computed normals point away from the centre
    for (let v = 0; v < 8; v++) {
      const n = [m.normal![v * 3], m.normal![v * 3 + 1], m.normal![v * 3 + 2]];
      const p = [m.position[v * 3], m.position[v * 3 + 1], m.position[v * 3 + 2]];
      expect(n[0] * p[0] + n[1] * p[1] + n[2] * p[2]).toBeGreaterThan(0);
    }
    for (let t = 0; t < 12; t++) {
      // each triangle faces outward: its normal points the same way as its centroid
      const n = faceNormal(m, t);
      let cx = 0;
      let cy = 0;
      let cz = 0;
      for (let j = 0; j < 3; j++) {
        const i = m.index[t * 3 + j] * 3;
        cx += m.position[i];
        cy += m.position[i + 1];
        cz += m.position[i + 2];
      }
      expect(n[0] * cx + n[1] * cy + n[2] * cz).toBeGreaterThan(0);
    }
  });

  it('all-triangle meshes keep the file index (fast path)', async () => {
    const m = await one({ vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0], polygons: [[0, 1, 2], [1, 3, 2]] });
    expect(Array.from(m.index)).toEqual([0, 1, 2, 1, 3, 2]);
    expect(m.area).toBeCloseTo(1, 9);
  });

  it('cuts a concave quad along the diagonal that stays inside', async () => {
    // dart: vertex 2 is pushed inside, so the 0–2 diagonal lies inside and 1–3 outside
    const quad = { vertices: [0, 0, 0, 2, 1, 0, 0.5, 1, 0, 0, 2, 0], polygons: [[0, 1, 2, 3]] };
    const m = await one(quad);
    expect(m.area).toBeCloseTo(1.25, 9); // shoelace area of the dart
    for (let t = 0; t < 2; t++) expect(faceNormal(m, t)[2]).toBeGreaterThan(0);
    // the other concave case: vertex 1 pushed inside, so only the 1–3 diagonal works
    const m2 = await one({ vertices: [0, 0, 0, 1, 0.5, 0, 2, 0, 0, 1, 2, 0], polygons: [[0, 1, 2, 3]] });
    expect(m2.area).toBeCloseTo(1.5, 9);
    for (let t = 0; t < 2; t++) expect(faceNormal(m2, t)[2]).toBeGreaterThan(0);
  });

  it('triangulates a concave n-gon with earcut, keeping the winding', async () => {
    // an L shape (6 corners) in the XZ plane, counter-clockwise seen from −Y (normal −Y)
    const verts = [0, 0, 0, 2, 0, 0, 2, 0, 1, 1, 0, 1, 1, 0, 2, 0, 0, 2];
    const ccwFromAbove = [0, 1, 2, 3, 4, 5];
    const m = await one({ vertices: verts, polygons: [ccwFromAbove] });
    expect(m.stats).toMatchObject({ triangles: 4, ngons: 1 });
    expect(m.area).toBeCloseTo(3, 9);
    // Newell normal of the polygon
    let ny = 0;
    for (let i = 0; i < 6; i++) {
      const a = ccwFromAbove[i] * 3;
      const b = ccwFromAbove[(i + 1) % 6] * 3;
      ny += (verts[a + 2] - verts[b + 2]) * (verts[a] + verts[b]);
    }
    for (let t = 0; t < 4; t++) expect(Math.sign(faceNormal(m, t)[1])).toBe(Math.sign(ny));
  });

  it('splits vertices for per-corner normals and UVs', async () => {
    const quad = { vertices: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], polygons: [[0, 1, 2], [0, 2, 3]] };
    const m = await one({
      ...quad,
      normals: { mapping: 'ByPolygonVertex', reference: 'Direct', data: [0, 0, 1, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 1, 0, 0] },
      uvs: { mapping: 'ByPolygonVertex', reference: 'IndexToDirect', data: [0, 0, 1, 0, 1, 1, 0, 1], index: [0, 1, 2, 0, 2, 3] },
    });
    // corners 0 and 2 are shared by both triangles but have different normals → 6 vertices
    expect(m.stats.vertices).toBe(6);
    expect(m.fileNormals).toBe(true);
    const tri = triangles(m);
    expect(tri).toEqual([
      [
        [0, 0, 0],
        [1, 0, 0],
        [1, 1, 0],
      ],
      [
        [0, 0, 0],
        [1, 1, 0],
        [0, 1, 0],
      ],
    ]);
    // vertex of the second triangle's first corner: normal +X, uv (0,0)
    const v = m.index[3];
    expect([m.normal![v * 3], m.normal![v * 3 + 1], m.normal![v * 3 + 2]]).toEqual([1, 0, 0]);
    expect([m.uv![v * 2], m.uv![v * 2 + 1]]).toEqual([0, 0]);
    const w = m.index[5];
    expect([m.uv![w * 2], m.uv![w * 2 + 1]]).toEqual([0, 1]);
  });

  it('records the control point of split vertices (weld) and none when nothing was split', async () => {
    const quad = { vertices: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], polygons: [[0, 1, 2], [0, 2, 3]] };
    const split = await one({
      ...quad,
      normals: { mapping: 'ByPolygonVertex', reference: 'Direct', data: [0, 0, 1, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 1, 0, 0] },
    });
    expect(split.weld).not.toBeNull();
    expect(split.weld!.length).toBe(6);
    // every vertex sits on its control point
    for (let v = 0; v < 6; v++) {
      const c = split.weld![v];
      for (let k = 0; k < 3; k++) expect(split.position[v * 3 + k] + split.origin[k]).toBeCloseTo(quad.vertices[c * 3 + k], 6);
    }
    expect((await one(quad)).weld).toBeNull();
    // indexed attributes that agree: split path, but no control point has two vertices
    const shared = await one({ ...quad, uvs: { mapping: 'ByPolygonVertex', reference: 'IndexToDirect', data: [0, 0, 1, 0, 1, 1, 0, 1], index: [0, 1, 2, 0, 2, 3] } });
    expect(shared.weld).toBeNull();
  });

  it('shares vertices when indexed attributes agree', async () => {
    const m = await one({
      vertices: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0],
      polygons: [[0, 1, 2], [0, 2, 3]],
      uvs: { mapping: 'ByPolygonVertex', reference: 'IndexToDirect', data: [0, 0, 1, 0, 1, 1, 0, 1], index: [0, 1, 2, 0, 2, 3] },
    });
    expect(m.stats.vertices).toBe(4);
  });

  it('converts sRGB vertex colours to linear 16-bit and drops all-white colours', async () => {
    const tri = { vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0], polygons: [[0, 1, 2]] };
    const m = await one({ ...tri, colors: { mapping: 'ByVertice', reference: 'Direct', data: [1, 0.5, 0, 1, 0.2, 0.2, 0.2, 0.5, 0, 0, 0, 1] } });
    const c = Array.from(m.color!).map((v) => v / 65535);
    expect(c[0]).toBeCloseTo(1, 4);
    expect(c[1]).toBeCloseTo(0.214, 3); // sRGB 0.5 → linear 0.214
    expect(c[3]).toBeCloseTo(1, 4); // alpha stays linear
    expect(c[7]).toBeCloseTo(0.5, 4);
    const white = await one({ ...tri, colors: { mapping: 'ByVertice', reference: 'Direct', data: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1] } });
    expect(white.color).toBeNull();
  });

  it('per-polygon colours split vertices', async () => {
    const quad = { vertices: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], polygons: [[0, 1, 2], [0, 2, 3]] };
    const m = await one({ ...quad, colors: { mapping: 'ByPolygon', reference: 'Direct', data: [1, 0, 0, 1, 0, 0, 1, 1] } });
    expect(m.stats.vertices).toBe(6);
    const red = m.index[0];
    const blue = m.index[3];
    expect(m.color![red * 4]).toBe(65535);
    expect(m.color![blue * 4 + 2]).toBe(65535);
    expect(m.color![blue * 4]).toBe(0);
  });

  it('groups triangles by material; −1 falls back to the first material', async () => {
    const quads = {
      vertices: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 2, 0, 0, 2, 1, 0],
      polygons: [
        [0, 1, 2, 3],
        [1, 4, 5, 2],
        [0, 2, 3],
      ],
    };
    const r = await importFbx(
      sceneFile({
        models: [{ name: 'M', mesh: { ...quads, materials: { mapping: 'ByPolygon', data: [1, 0, -1] } }, materials: [{ name: 'A' }, { name: 'B' }] }],
      }),
    );
    const m = r.meshes[0];
    expect(m.groups).toEqual([
      { start: 0, count: 9, material: 0 },
      { start: 9, count: 6, material: 1 },
    ]);
    expect(r.nodes[0].materials).toEqual([0, 1]);
    expect(m.warnings.join()).toMatch(/负数/);
    const uniform = await importFbx(sceneFile({ models: [{ name: 'M', mesh: { ...quads, materials: { mapping: 'ByPolygon', data: [-1, -1, -1] } } }] }));
    expect(uniform.meshes[0].groups).toEqual([{ start: 0, count: 15, material: 0 }]);
  });

  it('skips polygons with fewer than 3 corners without shifting per-polygon data', async () => {
    const m = await one({
      vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0],
      polygons: [[0, 1], [0, 1, 2], [1, 3, 2]],
      colors: { mapping: 'ByPolygon', reference: 'Direct', data: [0, 0, 0, 1, 1, 0, 0, 1, 0, 0, 1, 1] },
    });
    expect(m.stats).toMatchObject({ polygons: 2, triangles: 2, degenerate: 1 });
    // triangle 0 is file polygon 1 (red), triangle 1 is file polygon 2 (blue)
    expect(m.color![m.index[0] * 4]).toBe(65535);
    expect(m.color![m.index[3] * 4 + 2]).toBe(65535);
  });

  it('applies the geometric transform to vertices and normals', async () => {
    const m = await one(
      {
        vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0],
        polygons: [[0, 1, 2]],
        normals: { mapping: 'ByVertice', reference: 'Direct', data: [0, 0, 1, 0, 0, 1, 0, 0, 1] },
      },
      { GeometricTranslation: [10, 0, 0], GeometricRotation: [90, 0, 0], GeometricScaling: [2, 2, 2] },
    );
    expect(m.min[0]).toBeCloseTo(10, 9);
    expect(m.max[0]).toBeCloseTo(12, 9);
    // rotating 90° about X takes +Y to +Z and +Z (the normal) to −Y
    expect(m.max[2]).toBeCloseTo(2, 9);
    expect(m.normal![1]).toBeCloseTo(-1, 9);
  });

  it('shares one geometry between instancing models', async () => {
    const r = await importFbx(sceneFile({ models: [{ name: 'A', mesh: cubeMesh() }, { name: 'B', meshOf: 'A', props: { 'Lcl Translation': [5, 0, 0] } }] }));
    expect(r.meshes.length).toBe(1);
    expect(r.nodes.map((n) => n.meshes)).toEqual([[0], [0]]);
    expect(r.stats).toMatchObject({ meshNodes: 2, triangles: 24, vertices: 16 });
  });
});
