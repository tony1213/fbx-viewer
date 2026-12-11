import { describe, expect, it } from 'vitest';
import { analyzeTopology, labelPieces } from '../src/core/analysis/topology';
import { removeSmallPieces } from '../src/core/edit/prune';
import { repairMesh } from '../src/core/edit/repair';
import { vertexNormals } from '../src/core/fbx/geometry';
import { meshData, merge, sphere } from './helpers/meshes';

/** unit cube, 8 shared corners, wound outward */
const CUBE_POS = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1, 1];
const CUBE_TRIS = [
  [0, 2, 1], [0, 3, 2], // -z
  [4, 5, 6], [4, 6, 7], // +z
  [0, 1, 5], [0, 5, 4], // -y
  [3, 7, 6], [3, 6, 2], // +y
  [0, 4, 7], [0, 7, 3], // -x
  [1, 2, 6], [1, 6, 5], // +x
];

function cube(tris = CUBE_TRIS, offset = 0) {
  return { position: new Float32Array(CUBE_POS.map((v, i) => (i % 3 === 0 ? v + offset : v))), index: new Uint32Array(tris.flat()) };
}

const check = (m: { position: Float32Array; index: Uint32Array }, weld: Uint32Array | null = null) => analyzeTopology(m.position, m.index, weld);

describe('mesh check', () => {
  it('a cube is closed: one piece, volume 1, area 6', () => {
    const r = check(cube());
    expect(r).toMatchObject({ triangles: 12, vertices: 8, edges: 18, borderEdges: 0, nonManifoldEdges: 0, flippedEdges: 0, unbalancedEdges: 0, degenerate: 0, duplicates: 0, holeCount: 0, pieceCount: 1, closed: true, manifold: true });
    expect(r.volume).toBeCloseTo(1, 6);
    expect(r.area).toBeCloseTo(6, 6);
    expect(r.pieces[0]).toMatchObject({ triangles: 12, borderEdges: 0, nonManifoldEdges: 0, min: [0, 0, 0], max: [1, 1, 1] });
    expect(r.pieces[0].volume).toBeCloseTo(1, 6);
  });

  it('an open box has one hole: four edges, perimeter 4', () => {
    const r = check(cube(CUBE_TRIS.filter((_, i) => i !== 2 && i !== 3)));
    expect(r.closed).toBe(false);
    expect(r.borderEdges).toBe(4);
    expect(r.holeCount).toBe(1);
    expect(r.holes[0].edges).toBe(4);
    expect(r.holes[0].length).toBeCloseTo(4, 6);
    expect(r.holes[0].min).toEqual([0, 0, 1]);
    expect(r.holes[0].max).toEqual([1, 1, 1]);
    expect(r.borderLines.length).toBe(8);
    expect(r.pieces[0].borderEdges).toBe(4);
  });

  it('welds split vertices: a cube with a vertex per face corner is closed', () => {
    const position: number[] = [];
    const weld: number[] = [];
    const index: number[] = [];
    for (const t of CUBE_TRIS) {
      for (const v of t) {
        index.push(position.length / 3);
        position.push(CUBE_POS[v * 3], CUBE_POS[v * 3 + 1], CUBE_POS[v * 3 + 2]);
        weld.push(v);
      }
    }
    const m = { position: new Float32Array(position), index: new Uint32Array(index) };
    const unwelded = check(m);
    expect(unwelded.pieceCount).toBe(12);
    expect(unwelded.borderEdges).toBe(36);
    const r = check(m, new Uint32Array(weld));
    expect(r).toMatchObject({ vertices: 8, edges: 18, borderEdges: 0, pieceCount: 1, closed: true });
    expect(r.volume).toBeCloseTo(1, 6);
  });

  it('two cubes sharing an edge: non-manifold but closed (the volume is exact)', () => {
    // the second cube is the first moved by (1, 1, 0): they touch along the edge x = 1, y = 1
    const a = cube();
    const b = { position: new Float32Array(CUBE_POS.map((v, i) => (i % 3 === 2 ? v : v + 1))), index: new Uint32Array(CUBE_TRIS.flat()) };
    const m = merge(a, b);
    // weld the shared edge: b's corners (0, 0, z) are a's corners (1, 1, z)
    const weld = new Uint32Array(16).map((_, v) => v);
    weld[8] = 2; // b0 (1,1,0) = a2
    weld[12] = 6; // b4 (1,1,1) = a6
    const r = check(m, weld);
    expect(r.nonManifoldEdges).toBe(1);
    expect(r.manifold).toBe(false);
    expect(r.unbalancedEdges).toBe(0);
    expect(r.closed).toBe(true);
    expect(r.volume).toBeCloseTo(2, 6);
  });

  it('three faces on one edge: non-manifold', () => {
    const position = new Float32Array([0, 0, 0, 1, 0, 0, 0.5, 1, 0, 0.5, -1, 0, 0.5, 0, 1]);
    const r = check({ position, index: new Uint32Array([0, 1, 2, 1, 0, 3, 0, 1, 4]) });
    expect(r.nonManifoldEdges).toBe(1);
    expect(r.borderEdges).toBe(6);
    expect(Array.from(r.nonManifoldLines)).toEqual([0, 1]);
    expect(r.closed).toBe(false);
  });

  it('a duplicated face: counted, and its edges become non-manifold', () => {
    const r = check(cube([...CUBE_TRIS, [6, 4, 5]]));
    expect(r.duplicates).toBe(1);
    expect(r.nonManifoldEdges).toBe(3);
    expect(r.closed).toBe(false);
  });

  it('a face wound the other way: its three edges run the same way as their neighbours', () => {
    const tris = CUBE_TRIS.map((t, i) => (i === 2 ? [t[0], t[2], t[1]] : t));
    const r = check(cube(tris));
    expect(r.flippedEdges).toBe(3);
    expect(r.flippedLines.length).toBe(6);
    // no border, but the volume is no longer exact
    expect(r.borderEdges).toBe(0);
    expect(r.unbalancedEdges).toBe(3);
    expect(r.closed).toBe(false);
    // the whole cube turned inside out: still consistent, negative volume
    const inside = check(cube(CUBE_TRIS.map((t) => [t[0], t[2], t[1]])));
    expect(inside.flippedEdges).toBe(0);
    expect(inside.volume).toBeCloseTo(-1, 6);
  });

  it('degenerate triangles: a repeated corner, or no area', () => {
    const c = cube();
    const position = new Float32Array([...c.position, 2, 0, 0, 3, 0, 0, 4, 0, 0]);
    const index = new Uint32Array([...c.index, 0, 0, 1, 8, 9, 10]);
    const r = check({ position, index });
    expect(r.degenerate).toBe(2);
    // the repeated-corner triangle adds no edges; the flat one is a piece of its own with three border edges
    expect(r.borderEdges).toBe(3);
    expect(r.pieceCount).toBe(2);
    expect(r.pieces.map((p) => p.triangles)).toEqual([13, 1]);
  });

  it('pieces: two cubes and a sphere, largest first', () => {
    const s = sphere(1, 12, 24);
    const m = merge(cube(), cube(CUBE_TRIS, 3), s);
    const r = check(m);
    expect(r.pieceCount).toBe(3);
    expect(r.closed).toBe(true);
    expect(r.pieces.map((p) => p.triangles)).toEqual([s.index.length / 3, 12, 12]);
    expect(r.pieces[1].min[0] === 0 || r.pieces[2].min[0] === 0).toBe(true);
    const labels = labelPieces(m.index, m.position.length / 3);
    expect(labels.count).toBe(3);
    expect(Array.from(labels.sizes)).toEqual([12, 12, s.index.length / 3]);
  });

  it('a sphere is closed and its volume approaches 4/3 π r³', () => {
    const r = check(sphere(2, 96, 192));
    expect(r.closed).toBe(true);
    expect(r.flippedEdges).toBe(0);
    expect(r.volume / ((4 / 3) * Math.PI * 8)).toBeCloseTo(1, 2);
  });
});

describe('removing small pieces', () => {
  it('drops pieces below the size, keeps normals and groups', () => {
    const big = sphere(1, 24, 48);
    const small = sphere(0.1, 6, 12);
    for (let i = 0; i < small.position.length; i += 3) small.position[i] += 3;
    const m = merge(big, small);
    const data = meshData(m, { normal: vertexNormals(m.position, m.index) });
    const r = removeSmallPieces(data, 1000)!;
    expect(r.removedPieces).toBe(1);
    expect(r.removedTriangles).toBe(small.index.length / 3);
    expect(r.data.stats.triangles).toBe(big.index.length / 3);
    expect(r.data.stats.vertices).toBe(big.position.length / 3);
    expect(r.data.max[0]).toBeCloseTo(1, 5);
    expect(r.data.groups).toEqual([{ start: 0, count: big.index.length, material: 0 }]);
    // normals kept as they were (not recomputed); vertices are renumbered, so match them by position
    const key = (p: Float32Array, v: number) => `${p[v * 3]},${p[v * 3 + 1]},${p[v * 3 + 2]}`;
    const before = new Map<string, number>();
    for (let v = 0; v < data.stats.vertices; v++) before.set(key(data.position, v), v);
    for (let v = 0; v < r.data.stats.vertices; v++) {
      const s = before.get(key(r.data.position, v))!;
      expect([0, 1, 2].map((k) => r.data.normal![v * 3 + k])).toEqual([0, 1, 2].map((k) => data.normal![s * 3 + k]));
    }
    expect(removeSmallPieces(data, 10)).toBeNull();
    // the largest piece always stays
    expect(removeSmallPieces(data, 1e9)!.data.stats.triangles).toBe(big.index.length / 3);
  });
});

describe('repair', () => {
  const ALL = { duplicates: true, minPieceTriangles: 100, maxHoleEdges: 64 };

  it('fills a four-edge hole with a fan around its centre, wound like the faces around it', () => {
    const box = cube(CUBE_TRIS.filter((_, i) => i !== 2 && i !== 3));
    const data = meshData(box, { normal: vertexNormals(box.position, box.index) });
    const r = repairMesh(data, ALL)!;
    expect(r).toMatchObject({ holes: 1, holesLeft: 0, duplicates: 0, degenerate: 0, pieces: 0 });
    expect(r.data.stats.triangles).toBe(14);
    expect(r.data.stats.vertices).toBe(9);
    const after = check(r.data);
    expect(after).toMatchObject({ closed: true, flippedEdges: 0, borderEdges: 0 });
    expect(after.volume).toBeCloseTo(1, 6);
    // the centre vertex sits in the middle of the rim, its normal along the face normals around it
    const c = r.data.stats.vertices - 1;
    expect(Array.from(r.data.position.subarray(c * 3, c * 3 + 3))).toEqual([0.5, 0.5, 1]);
  });

  it('a three-edge hole gets one triangle', () => {
    const r = repairMesh(meshData(cube(CUBE_TRIS.slice(1))), ALL)!;
    expect(r.holes).toBe(1);
    expect(r.data.stats.triangles).toBe(12);
    expect(r.data.stats.vertices).toBe(8);
    expect(check(r.data)).toMatchObject({ closed: true, flippedEdges: 0 });
  });

  it('a copy wound the same way goes; a face and its reverse go together', () => {
    const same = repairMesh(meshData(cube([...CUBE_TRIS, [5, 6, 4]])), ALL)!;
    expect(same.duplicates).toBe(1);
    expect(check(same.data)).toMatchObject({ closed: true, triangles: 12 });
    // a fin: a back-to-back pair standing on an edge of the cube
    const c = cube();
    const position = new Float32Array([...c.position, 0.5, 0.5, 2]);
    const fin = repairMesh(meshData({ position, index: new Uint32Array([...c.index, 4, 5, 8, 5, 4, 8]) }), ALL)!;
    expect(fin.duplicates).toBe(2);
    expect(check(fin.data)).toMatchObject({ closed: true, triangles: 12, nonManifoldEdges: 0 });
  });

  it('removes duplicates, degenerate faces and small pieces; leaves big holes open', () => {
    const c = cube([...CUBE_TRIS, [6, 4, 5]]);
    const position = new Float32Array([...c.position, 2, 0, 0, 3, 0, 0, 4, 0, 0]);
    const index = new Uint32Array([...c.index, 0, 0, 1, 8, 9, 10]);
    const r = repairMesh(meshData({ position, index }), ALL)!;
    // [6, 4, 5] is [4, 5, 6] turned: the same winding, so only the copy goes; [0, 0, 1] has a repeated corner
    expect(r).toMatchObject({ duplicates: 1, degenerate: 1, holes: 0, holesLeft: 0 });
    // the flat triangle stays as a face, but it is a small piece of its own
    expect(r.pieceTriangles).toBe(1);
    expect(check(r.data)).toMatchObject({ closed: true, pieceCount: 1, triangles: 12, duplicates: 0, degenerate: 0 });
    const open = repairMesh(meshData(cube(CUBE_TRIS.filter((_, i) => i !== 2 && i !== 3))), { ...ALL, maxHoleEdges: 3 });
    expect(open).toBeNull();
    expect(repairMesh(meshData(cube()), ALL)).toBeNull();
  });

  it('works on welded split meshes', () => {
    const position: number[] = [];
    const weld: number[] = [];
    const index: number[] = [];
    for (const t of CUBE_TRIS.slice(0, 10)) {
      for (const v of t) {
        index.push(position.length / 3);
        position.push(CUBE_POS[v * 3], CUBE_POS[v * 3 + 1], CUBE_POS[v * 3 + 2]);
        weld.push(v);
      }
    }
    const data = meshData({ position: new Float32Array(position), index: new Uint32Array(index) }, { weld: new Uint32Array(weld) as Uint32Array<ArrayBuffer> });
    const r = repairMesh(data, ALL)!;
    expect(r.holes).toBe(1);
    const after = check(r.data, r.data.weld);
    expect(after).toMatchObject({ closed: true, flippedEdges: 0 });
    expect(after.volume).toBeCloseTo(1, 6);
  });
});
