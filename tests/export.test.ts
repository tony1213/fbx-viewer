import { describe, expect, it } from 'vitest';
import { Box3, BufferGeometry, Matrix4, Mesh, Vector3 } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import type { ExportJob, ExportOutput, ExportPart } from '../src/core/export/common';
import { writeGlb } from '../src/core/export/glb';
import { writeObj } from '../src/core/export/obj';
import { writePly } from '../src/core/export/ply';
import { writeStl } from '../src/core/export/stl';
import { vertexNormals } from '../src/core/fbx/geometry';
import { sphere } from './helpers/meshes';

function bytesOf(out: ExportOutput): Uint8Array<ArrayBuffer> {
  const parts = [...out.chunks];
  const all = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return all;
}

/** Signed volume of a non-indexed or indexed geometry. */
function volume(g: BufferGeometry): number {
  const p = g.getAttribute('position');
  const idx = g.getIndex();
  const n = idx ? idx.count : p.count;
  const v = (i: number) => new Vector3().fromBufferAttribute(p, idx ? idx.getX(i) : i);
  let s = 0;
  for (let i = 0; i < n; i += 3) s += v(i).dot(v(i + 1).cross(v(i + 2)));
  return s / 6;
}

/** A sphere of radius 10 at (100, 0, 0) in mesh coordinates, red, with UVs; and a second, smaller one. */
function job(matrix: Matrix4, colors = true): ExportJob {
  const s = sphere(10, 24, 48);
  const n = s.position.length / 3;
  const color = new Uint16Array(n * 4);
  for (let v = 0; v < n; v++) color.set([65535, 0, 0, 65535], v * 4);
  const uv = new Float32Array(n * 2);
  for (let v = 0; v < n; v++) uv.set([0.25, 0.75], v * 2);
  const position = new Float32Array(s.position);
  for (let v = 0; v < n; v++) position[v * 3] += 100;
  const big: ExportPart = {
    name: '大球',
    position,
    normal: vertexNormals(position, s.index),
    color,
    uv,
    index: s.index,
    groups: [{ start: 0, count: s.index.length, material: 0 }],
    matrix: matrix.elements,
  };
  const t = sphere(2, 8, 16);
  const small: ExportPart = { name: 'small', position: t.position, normal: vertexNormals(t.position, t.index), color: null, uv: null, index: t.index, groups: [{ start: 0, count: t.index.length, material: 1 }], matrix: matrix.elements };
  return {
    parts: [big, small],
    materials: [
      { name: 'skin', color: [1, 1, 1], opacity: 1, texture: null },
      { name: 'blue', color: [0, 0, 1], opacity: 1, texture: null },
    ],
    colors,
    unit: 'mm',
  };
}

const TRIS = 24 * 48 * 2 - 2 * 48 + (8 * 16 * 2 - 2 * 16);
const VERTS = 23 * 48 + 2 + (7 * 16 + 2);

describe('export', () => {
  it('STL: triangles, transformed, outward after a mirror', () => {
    // mirror X, then millimetres → centimetres
    const m = new Matrix4().makeScale(0.1, 0.1, 0.1).multiply(new Matrix4().makeScale(-1, 1, 1));
    const out = writeStl(job(m));
    const bytes = bytesOf(out);
    expect(bytes.length).toBe(out.size);
    expect(new TextDecoder().decode(bytes.subarray(0, 5))).not.toBe('solid');
    const g = new STLLoader().parse(bytes.buffer);
    expect(g.getAttribute('position').count).toBe(TRIS * 3);
    const box = new Box3().setFromBufferAttribute(g.getAttribute('position') as never);
    // the big sphere around x = −10 cm, the small one at the origin
    expect(box.min.x).toBeCloseTo(-11, 4);
    expect(box.max.x).toBeCloseTo(0.2, 4);
    // the mirrored spheres still face outward: positive volume (1 cm radius sphere ≈ 4.19 cm³)
    expect(volume(g)).toBeGreaterThan(4);
  });

  it('PLY: vertices with normals and sRGB colours, triangle lists', () => {
    const out = writePly(job(new Matrix4()));
    const bytes = bytesOf(out);
    expect(bytes.length).toBe(out.size);
    const g = new PLYLoader().parse(bytes.buffer);
    expect(g.getAttribute('position').count).toBe(VERTS);
    expect(g.getIndex()!.count).toBe(TRIS * 3);
    expect(g.getAttribute('normal')).toBeDefined();
    const c = g.getAttribute('color');
    // red vertex colours, then the blue material colour of the second part
    expect(c.getX(0)).toBeCloseTo(1, 2);
    expect(c.getY(0)).toBeCloseTo(0, 2);
    expect(c.getZ(VERTS - 1)).toBeCloseTo(1, 2);
    expect(volume(g)).toBeGreaterThan(4000);
  });

  it('OBJ: text with vertex colours, normals and texture coordinates', () => {
    const out = writeObj(job(new Matrix4()), 4);
    const bytes = bytesOf(out);
    const text = new TextDecoder().decode(bytes);
    expect(text.split('\n').filter((l) => l.startsWith('v ')).length).toBe(VERTS);
    expect(text).toContain('o 大球');
    const group = new OBJLoader().parse(text);
    const meshes = group.children as Mesh[];
    expect(meshes.length).toBe(2);
    const tris = meshes.reduce((s, m) => s + m.geometry.getAttribute('position').count / 3, 0);
    expect(tris).toBe(TRIS);
    expect(meshes[0].geometry.getAttribute('color')).toBeDefined();
    expect(meshes[0].geometry.getAttribute('uv')).toBeDefined();
    expect(volume(meshes[0].geometry)).toBeGreaterThan(4000);
    // estimate within 25%
    expect(Math.abs(bytes.length / out.size - 1)).toBeLessThan(0.25);
  });

  it('GLB: loads back with two meshes, colours, UVs and materials', async () => {
    const out = writeGlb(job(new Matrix4().makeScale(0.001, 0.001, 0.001)));
    const bytes = bytesOf(out);
    expect(bytes.length).toBe(out.size);
    const gltf = await new GLTFLoader().parseAsync(bytes.buffer, '');
    const meshes: Mesh[] = [];
    gltf.scene.traverse((o) => {
      if ((o as Mesh).isMesh) meshes.push(o as Mesh);
    });
    expect(meshes.length).toBe(2);
    const [big, small] = meshes;
    expect(big.name).toBe('大球');
    expect(big.geometry.getIndex()!.count / 3).toBe(24 * 48 * 2 - 2 * 48);
    expect(big.geometry.getAttribute('color').itemSize).toBe(4);
    expect(big.geometry.getAttribute('uv').getY(0)).toBeCloseTo(0.25, 5);
    const box = new Box3().setFromObject(big);
    expect(box.min.x).toBeCloseTo(0.09, 5);
    expect(box.max.x).toBeCloseTo(0.11, 5);
    expect((small.material as unknown as { color: { b: number } }).color.b).toBeCloseTo(1, 3);
  });
});
