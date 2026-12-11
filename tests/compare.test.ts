import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { fbxMesh, readMeshFile, sceneMesh } from '../src/core/compare-file';
import { importFbx } from '../src/core/fbx/import';
import { cubeMesh, sceneFile } from './helpers/fbx-writer';

/** a unit cube from (0,0,0) to (1,1,1), wound outward */
const CUBE_V = [
  [0, 0, 0],
  [1, 0, 0],
  [1, 1, 0],
  [0, 1, 0],
  [0, 0, 1],
  [1, 0, 1],
  [1, 1, 1],
  [0, 1, 1],
];
const CUBE_F = [
  [0, 2, 1],
  [0, 3, 2],
  [4, 5, 6],
  [4, 6, 7],
  [0, 1, 5],
  [0, 5, 4],
  [2, 3, 7],
  [2, 7, 6],
  [1, 2, 6],
  [1, 6, 5],
  [3, 0, 4],
  [3, 4, 7],
];

/** signed volume of a merged mesh (positions relative to its centre: the volume does not depend on it) */
function volumeOf(m: { position: Float32Array; index: Uint32Array }): number {
  const P = m.position;
  let v = 0;
  for (let i = 0; i < m.index.length; i += 3) {
    const [a, b, c] = [m.index[i] * 3, m.index[i + 1] * 3, m.index[i + 2] * 3];
    v += P[a] * (P[b + 1] * P[c + 2] - P[b + 2] * P[c + 1]) - P[a + 1] * (P[b] * P[c + 2] - P[b + 2] * P[c]) + P[a + 2] * (P[b] * P[c + 1] - P[b + 1] * P[c]);
  }
  return v / 6;
}

const plyText = (comment: string) =>
  [
    'ply',
    'format ascii 1.0',
    ...(comment ? [`comment ${comment}`] : []),
    `element vertex ${CUBE_V.length}`,
    'property float x',
    'property float y',
    'property float z',
    `element face ${CUBE_F.length}`,
    'property list uchar int vertex_indices',
    'end_header',
    ...CUBE_V.map((v) => v.map((x) => x + 10).join(' ')),
    ...CUBE_F.map((f) => `3 ${f.join(' ')}`),
    '',
  ].join('\n');

function stlBinary(header: string): ArrayBuffer {
  const buf = new ArrayBuffer(84 + CUBE_F.length * 50);
  const bytes = new Uint8Array(buf);
  bytes.set(new TextEncoder().encode(header).slice(0, 80));
  const dv = new DataView(buf);
  dv.setUint32(80, CUBE_F.length, true);
  CUBE_F.forEach((f, i) => {
    const at = 84 + i * 50;
    // normals left zero, as some writers do
    f.forEach((vi, k) => CUBE_V[vi].forEach((x, j) => dv.setFloat32(at + 12 + k * 12 + j * 4, x, true)));
  });
  return buf;
}

describe('comparison files', () => {
  it('PLY: our unit note, positions about the centre', async () => {
    const s = await readMeshFile('v2.ply', new Blob([plyText('exported by FBX Viewer, unit: cm')]));
    expect(s.format).toBe('PLY');
    expect(s.unit).toBe('cm');
    expect(s.unitSource).toBe('note');
    expect(s.triangles).toBe(12);
    expect(s.center.toArray()).toEqual([10.5, 10.5, 10.5]);
    // back in file coordinates: the cube at 10..11
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < s.position.length; i += 3) {
      min = Math.min(min, s.position[i] + s.center.x);
      max = Math.max(max, s.position[i] + s.center.x);
    }
    expect([min, max]).toEqual([10, 11]);
    expect(volumeOf(s)).toBeCloseTo(1, 6);
  });

  it('PLY without a note: millimetres, a guess', async () => {
    const s = await readMeshFile('scan.ply', new Blob([plyText('')]));
    expect(s.unit).toBe('mm');
    expect(s.unitSource).toBe('guess');
  });

  it('binary STL: unit note in the header, no normals used', async () => {
    const s = await readMeshFile('v2.stl', new Blob([new Uint8Array(stlBinary('binary STL by FBX Viewer, unit: m'))]));
    expect(s.unit).toBe('m');
    expect(s.normal).toBeNull();
    expect(s.triangles).toBe(12);
    expect(volumeOf(s)).toBeCloseTo(1, 6);
  });

  it('OBJ: the Chinese unit note', async () => {
    const obj = ['# FBX 查看器（FBX Viewer）导出，单位：in', ...CUBE_V.map((v) => `v ${v.join(' ')}`), ...CUBE_F.map((f) => `f ${f.map((i) => i + 1).join(' ')}`), ''].join('\n');
    const s = await readMeshFile('v2.obj', new Blob([obj]));
    expect(s.unit).toBe('in');
    expect(s.triangles).toBe(12);
    expect(volumeOf(s)).toBeCloseTo(1, 6);
  });

  it('rejects other formats', async () => {
    await expect(readMeshFile('a.3ds', new Blob(['x']))).rejects.toThrow(/只支持/);
  });

  it('scene meshes: node transforms applied, a mirror keeps the solid outward', () => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(CUBE_V.flat()), 3));
    g.setIndex(CUBE_F.flat());
    const root = new THREE.Group();
    const a = new THREE.Mesh(g);
    a.position.set(5, 0, 0);
    a.scale.set(2, 2, 2);
    const b = new THREE.Mesh(g);
    b.scale.set(-1, 1, 1);
    root.add(a, b);
    const m = sceneMesh(root);
    expect(m.triangles).toBe(24);
    // 8 + 1, both outward
    expect(volumeOf(m)).toBeCloseTo(9, 5);
    // a spans x 5..7, b spans x −1..0
    expect(m.center.x).toBeCloseTo(3, 6);
  });

  it('FBX: every node drawing the geometry, placed by its transform', async () => {
    const r = await importFbx(
      sceneFile({
        models: [
          { name: 'A', mesh: cubeMesh('A', 1), props: { 'Lcl Translation': [5, 0, 0], 'Lcl Scaling': [2, 2, 2] } },
          { name: 'B', meshOf: 'A', props: { 'Lcl Scaling': [-1, 1, 1] } },
        ],
      }),
    );
    const m = fbxMesh(r);
    expect(m.triangles).toBe(24);
    expect(volumeOf(m)).toBeCloseTo(9, 5);
    expect(m.center.x).toBeCloseTo(3, 6);
  });
});
