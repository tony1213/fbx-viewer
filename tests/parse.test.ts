import { describe, expect, it } from 'vitest';
import { decodeArray, decodeArraySync } from '../src/core/fbx/arrays';
import { importFbx, readFbx } from '../src/core/fbx/import';
import { buildScene, objectName } from '../src/core/fbx/scene';
import { childNode, isArray, topNode, type FbxArray } from '../src/core/fbx/types';
import { D, I, L, S, arrD, arrI, cubeMesh, node, sceneFile, writeAsciiFbx, writeBinaryFbx } from './helpers/fbx-writer';

const makeTree = (raw = false) => [
  node('FBXHeaderExtension', [], [node('FBXVersion', [I(7400)])]),
  node('Objects', [], [
    node('Geometry', [L(123456789012345678n), S('脸皮\x00\x01Geometry'), S('Mesh')], [
      node('Vertices', [arrD([0, 1.5, -2.25, 3e10, -4e-7, 5], raw)]),
      node('PolygonVertexIndex', [arrI([0, 1, -3, 2, 1, -1], raw)]),
      node('Empty', []),
    ]),
  ]),
  node('Connections', [], []),
];

describe('binary reader', () => {
  for (const version of [7400, 7500]) {
    for (const raw of [false, true]) {
      it(`reads version ${version} (${raw ? 'raw' : 'zlib'} arrays)`, async () => {
        const doc = readFbx(writeBinaryFbx(makeTree(raw), version));
        expect(doc.binary).toBe(true);
        expect(doc.version).toBe(version);
        const g = childNode(topNode(doc, 'Objects'), 'Geometry')!;
        expect(g.props[0]).toBe(123456789012345678n);
        expect(objectName(g.props[1] as string)).toBe('脸皮');
        expect(g.props[2]).toBe('Mesh');
        const verts = childNode(g, 'Vertices')!.props[0] as FbxArray;
        expect(isArray(verts)).toBe(true);
        expect(verts.length).toBe(6);
        expect(verts.encoding).toBe(raw ? 0 : 1);
        expect(Array.from(decodeArraySync(doc, verts) as Float64Array)).toEqual([0, 1.5, -2.25, 3e10, -4e-7, 5]);
        expect(Array.from((await decodeArray(doc, childNode(g, 'PolygonVertexIndex')!.props[0] as FbxArray)) as Int32Array)).toEqual([0, 1, -3, 2, 1, -1]);
        expect(childNode(g, 'Empty')!.props).toEqual([]);
      });
    }
  }

  it('inflates large arrays with DecompressionStream', async () => {
    const big = Array.from({ length: 400_000 }, (_, i) => Math.sin(i) * 1000);
    const nodes = [node('Objects', [], [node('Geometry', [L(1), S('g\x00\x01Geometry'), S('Mesh')], [node('Vertices', [arrD(big)])])])];
    const doc = readFbx(writeBinaryFbx(nodes, 7500));
    const a = childNode(childNode(topNode(doc, 'Objects'), 'Geometry'), 'Vertices')!.props[0] as FbxArray;
    expect(a.byteLength).toBeGreaterThan(1 << 20);
    const out = (await decodeArray(doc, a)) as Float64Array;
    expect(out.length).toBe(big.length);
    expect(out[123_456]).toBe(big[123_456]);
  });

  it('rejects truncated files with a Chinese message', () => {
    const bytes = writeBinaryFbx(makeTree(), 7500);
    expect(() => readFbx(bytes.slice(0, bytes.length - 300))).toThrow(/不完整或已损坏/);
  });

  it('rejects files that are not FBX', () => {
    expect(() => readFbx(new TextEncoder().encode('solid cube\nendsolid') as Uint8Array<ArrayBuffer>)).toThrow(/不是 FBX/);
  });
});

describe('ASCII reader', () => {
  it('reads the same tree as the binary reader', async () => {
    const nodes = [
      node('FBXHeaderExtension', [], [node('FBXVersion', [I(7400)])]),
      node('Objects', [], [
        node('Model', [L(9007199254740993n), S('模型 A\x00\x01Model'), S('Mesh')], [
          node('Properties70', [], [node('P', [S('Lcl Translation'), S('Lcl Translation'), S(''), S('A'), D(1.5), D(-2), D(3e-3)])]),
        ]),
        node('Geometry', [L(5), S('g\x00\x01Geometry'), S('Mesh')], [node('Vertices', [arrD([0.5, -1, 2e5, 3, 4, 5])]), node('PolygonVertexIndex', [arrI([0, 1, -3])])]),
      ]),
      node('Connections', [], [node('C', [S('OO'), L(9007199254740993n), L(0)])]),
    ];
    const doc = readFbx(writeAsciiFbx(nodes));
    expect(doc.binary).toBe(false);
    expect(doc.version).toBe(7400);
    const objects = topNode(doc, 'Objects')!;
    const model = childNode(objects, 'Model')!;
    expect(model.props[0]).toBe(9007199254740993n); // beyond 2^53: kept exactly
    expect(objectName(model.props[1] as string)).toBe('模型 A');
    const p = childNode(childNode(model, 'Properties70'), 'P')!;
    expect(p.props.slice(4)).toEqual([1.5, -2, 3e-3]);
    const g = childNode(objects, 'Geometry')!;
    const v = childNode(g, 'Vertices')!.props[0] as FbxArray;
    expect(Array.from((await decodeArray(doc, v)) as Float64Array)).toEqual([0.5, -1, 2e5, 3, 4, 5]);
    const pvi = childNode(g, 'PolygonVertexIndex')!.props[0] as FbxArray;
    expect(pvi.type).toBe('i');
    expect(Array.from(pvi.values!)).toEqual([0, 1, -3]);
    expect(childNode(topNode(doc, 'Connections'), 'C')!.props).toEqual(['OO', 9007199254740993n, 0]);
  });

  it('imports an ASCII scene like the binary one', async () => {
    const scene = { models: [{ name: 'Cube', mesh: cubeMesh(), props: { 'Lcl Translation': [1, 2, 3] } }] };
    const a = await importFbx(sceneFile(scene, 'ascii'));
    const b = await importFbx(sceneFile(scene, 'binary'));
    expect(a.binary).toBe(false);
    expect(a.stats).toMatchObject({ vertices: 8, triangles: 12, polygons: 6 });
    expect(Array.from(a.meshes[0].index)).toEqual(Array.from(b.meshes[0].index));
    expect(Array.from(a.meshes[0].position)).toEqual(Array.from(b.meshes[0].position));
    expect(a.nodes[0].matrix).toEqual(b.nodes[0].matrix);
  });
});

describe('scene', () => {
  it('reads connections, hierarchy, global settings and flags', () => {
    const bytes = sceneFile({
      unitScaleFactor: 0.1,
      upAxis: 2,
      models: [{ name: 'Root', children: [{ name: 'Child', mesh: cubeMesh(), materials: [{ name: 'Red', color: [1, 0, 0] }] }] }],
      extraObjects: [node('Deformer', [L(99), S('skin\x00\x01Deformer'), S('Skin')], [])],
    });
    const scene = buildScene(readFbx(bytes));
    expect(scene.global.unitScaleFactor).toBe(0.1);
    expect(scene.global.upAxis).toBe(2);
    expect(scene.roots.map((m) => m.name)).toEqual(['Root']);
    const child = scene.roots[0].children[0];
    expect(child.name).toBe('Child');
    expect(child.geometryIds.length).toBe(1);
    expect(child.materialIds.length).toBe(1);
    expect(scene.hasSkin).toBe(true);
    expect(scene.hasAnimation).toBe(false);
  });

  it('refuses FBX 6 files', () => {
    const bytes = writeBinaryFbx([node('Objects', [], [])], 6100);
    expect(() => buildScene(readFbx(bytes))).toThrow(/版本太旧/);
  });
});
