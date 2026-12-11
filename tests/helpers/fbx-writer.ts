/**
 * Writes small FBX files for tests: binary (7400 with 32-bit, 7500 with 64-bit record headers, arrays raw or zlib)
 * and ASCII. `sceneNodes` builds a complete FBX 7 document (header, global settings, objects, connections) from a
 * compact description of models, meshes and materials.
 */
import { deflateSync } from 'node:zlib';

export type WValue =
  | { t: 'Y' | 'I' | 'F' | 'D'; v: number }
  | { t: 'C'; v: boolean }
  | { t: 'L'; v: bigint }
  | { t: 'S'; v: string }
  | { t: 'R'; v: Uint8Array }
  | { t: 'f' | 'd' | 'i' | 'l' | 'b'; v: ArrayLike<number>; raw?: boolean };

export interface WNode {
  name: string;
  props: WValue[];
  children: WNode[];
}

export const node = (name: string, props: WValue[] = [], children: WNode[] = []): WNode => ({ name, props, children });
export const I = (v: number): WValue => ({ t: 'I', v });
export const D = (v: number): WValue => ({ t: 'D', v });
export const L = (v: bigint | number): WValue => ({ t: 'L', v: BigInt(v) });
export const S = (v: string): WValue => ({ t: 'S', v });
export const C = (v: boolean): WValue => ({ t: 'C', v });
export const R = (v: Uint8Array): WValue => ({ t: 'R', v });
export const arrD = (v: ArrayLike<number>, raw = false): WValue => ({ t: 'd', v, raw });
export const arrI = (v: ArrayLike<number>, raw = false): WValue => ({ t: 'i', v, raw });

// ---------------------------------------------------------------------------
// binary
// ---------------------------------------------------------------------------

class Out {
  buf = new Uint8Array(1 << 16);
  dv = new DataView(this.buf.buffer);
  len = 0;
  ensure(n: number) {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < this.len + n) cap *= 2;
    const b = new Uint8Array(cap);
    b.set(this.buf.subarray(0, this.len));
    this.buf = b;
    this.dv = new DataView(b.buffer);
  }
  u8(v: number) {
    this.ensure(1);
    this.buf[this.len++] = v;
  }
  bytes(b: Uint8Array) {
    this.ensure(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }
  u32(v: number) {
    this.ensure(4);
    this.dv.setUint32(this.len, v, true);
    this.len += 4;
  }
  u64(v: number) {
    this.ensure(8);
    this.dv.setBigUint64(this.len, BigInt(v), true);
    this.len += 8;
  }
}

const utf8 = new TextEncoder();
const ELEMENT: Record<string, number> = { f: 4, d: 8, i: 4, l: 8, b: 1 };

function arrayBytes(t: string, v: ArrayLike<number>): Uint8Array {
  const n = v.length;
  const out = new Uint8Array(n * ELEMENT[t]);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < n; i++) {
    if (t === 'f') dv.setFloat32(i * 4, v[i], true);
    else if (t === 'd') dv.setFloat64(i * 8, v[i], true);
    else if (t === 'i') dv.setInt32(i * 4, v[i], true);
    else if (t === 'l') dv.setBigInt64(i * 8, BigInt(v[i]), true);
    else out[i] = v[i] ? 1 : 0;
  }
  return out;
}

function writeProp(o: Out, p: WValue) {
  o.u8(p.t.charCodeAt(0));
  switch (p.t) {
    case 'Y':
      o.ensure(2);
      o.dv.setInt16(o.len, p.v, true);
      o.len += 2;
      return;
    case 'C':
      o.u8(p.v ? 1 : 0);
      return;
    case 'I':
      o.ensure(4);
      o.dv.setInt32(o.len, p.v, true);
      o.len += 4;
      return;
    case 'F':
      o.ensure(4);
      o.dv.setFloat32(o.len, p.v, true);
      o.len += 4;
      return;
    case 'D':
      o.ensure(8);
      o.dv.setFloat64(o.len, p.v, true);
      o.len += 8;
      return;
    case 'L':
      o.ensure(8);
      o.dv.setBigInt64(o.len, p.v, true);
      o.len += 8;
      return;
    case 'S': {
      const b = utf8.encode(p.v);
      o.u32(b.length);
      o.bytes(b);
      return;
    }
    case 'R':
      o.u32(p.v.length);
      o.bytes(p.v);
      return;
    default: {
      const data = arrayBytes(p.t, p.v);
      const stored = p.raw ? data : new Uint8Array(deflateSync(data));
      o.u32(p.v.length);
      o.u32(p.raw ? 0 : 1);
      o.u32(stored.length);
      o.bytes(stored);
    }
  }
}

function writeNodeBinary(o: Out, n: WNode, wide: boolean) {
  const word = wide ? (v: number) => o.u64(v) : (v: number) => o.u32(v);
  const start = o.len;
  word(0); // end offset, patched below
  word(n.props.length);
  word(0); // property bytes, patched below
  const name = utf8.encode(n.name);
  o.u8(name.length);
  o.bytes(name);
  const propsStart = o.len;
  for (const p of n.props) writeProp(o, p);
  const propBytes = o.len - propsStart;
  for (const c of n.children) writeNodeBinary(o, c, wide);
  // like the FBX SDK: a null record closes nested lists, and nodes without properties
  if (n.children.length || !n.props.length) for (let i = 0; i < (wide ? 25 : 13); i++) o.u8(0);
  const end = o.len;
  if (wide) {
    o.dv.setBigUint64(start, BigInt(end), true);
    o.dv.setBigUint64(start + 16, BigInt(propBytes), true);
  } else {
    o.dv.setUint32(start, end, true);
    o.dv.setUint32(start + 8, propBytes, true);
  }
}

export function writeBinaryFbx(nodes: WNode[], version = 7400): Uint8Array<ArrayBuffer> {
  const o = new Out();
  o.bytes(utf8.encode('Kaydara FBX Binary  \0'));
  o.u8(0x1a);
  o.u8(0x00);
  o.u32(version);
  const wide = version >= 7500;
  for (const n of nodes) writeNodeBinary(o, n, wide);
  for (let i = 0; i < (wide ? 25 : 13); i++) o.u8(0);
  // a footer of the usual shape (readers ignore it)
  o.bytes(new Uint8Array(16).fill(0xfa));
  o.bytes(new Uint8Array(4));
  o.u32(version);
  o.bytes(new Uint8Array(120));
  return o.buf.slice(0, o.len);
}

// ---------------------------------------------------------------------------
// ASCII
// ---------------------------------------------------------------------------

/** "Name\x00\x01Class" (binary convention) → "Class::Name" (ASCII convention) */
const asciiName = (s: string) => {
  const i = s.indexOf('\x00\x01');
  return i >= 0 ? `${s.slice(i + 2)}::${s.slice(0, i)}` : s;
};

function asciiValue(p: WValue): string {
  switch (p.t) {
    case 'S':
      return `"${asciiName(p.v)}"`;
    case 'C':
      return p.v ? 'T' : 'F';
    case 'L':
      return p.v.toString();
    case 'R':
      return `"${Buffer.from(p.v).toString('base64')}"`;
    case 'Y':
    case 'I':
    case 'F':
    case 'D':
      return String(p.v);
    default:
      return `*${p.v.length}`;
  }
}

function writeNodeAscii(lines: string[], n: WNode, depth: number) {
  const pad = '\t'.repeat(depth);
  const arr = n.props.length === 1 && 'fdilb'.includes(n.props[0].t) ? (n.props[0] as { v: ArrayLike<number> }) : null;
  const head = `${pad}${n.name}: ${n.props.map(asciiValue).join(', ')}`;
  if (arr) {
    lines.push(`${head} {`);
    const values = Array.from(arr.v, (x) => String(x));
    // split long lists over several lines, as exporters do
    const rows: string[] = [];
    for (let i = 0; i < values.length; i += 8) rows.push(values.slice(i, i + 8).join(','));
    lines.push(`${pad}\ta: ${rows.join(',\n' + pad + '\t')}`);
    lines.push(`${pad}}`);
    return;
  }
  if (!n.children.length) {
    lines.push(head);
    return;
  }
  lines.push(`${head} {`);
  for (const c of n.children) writeNodeAscii(lines, c, depth + 1);
  lines.push(`${pad}}`);
}

export function writeAsciiFbx(nodes: WNode[], version = 7400): Uint8Array<ArrayBuffer> {
  const v = String(version);
  const lines = [`; FBX ${v[0]}.${v[1]}.${v[2]} project file`, '; ----------------------------------------------------', ''];
  for (const n of nodes) writeNodeAscii(lines, n, 0);
  return utf8.encode(lines.join('\n') + '\n') as Uint8Array<ArrayBuffer>;
}

// ---------------------------------------------------------------------------
// scenes
// ---------------------------------------------------------------------------

export interface TestLayer {
  mapping: 'ByVertice' | 'ByPolygonVertex' | 'ByPolygon' | 'AllSame';
  reference: 'Direct' | 'IndexToDirect';
  data: number[];
  index?: number[];
}

export interface TestMesh {
  name?: string;
  vertices: number[];
  /** corner lists of control point indices */
  polygons: number[][];
  normals?: TestLayer;
  uvs?: TestLayer;
  colors?: TestLayer;
  materials?: { mapping: 'ByPolygon' | 'AllSame'; data: number[] };
}

export interface TestMaterial {
  name: string;
  color?: [number, number, number];
  opacity?: number;
  /** diffuse texture: embedded when `content` is given, else only referenced by file name */
  texture?: { fileName: string; content?: Uint8Array };
}

export interface TestModel {
  name: string;
  type?: 'Mesh' | 'Null' | 'LimbNode' | 'Camera';
  /** Properties70 of the model: vectors ('Lcl Translation': [x, y, z]) or enums ('RotationOrder': 2) */
  props?: Record<string, number | number[]>;
  mesh?: TestMesh;
  /** share the geometry of an earlier model (instancing) */
  meshOf?: string;
  materials?: TestMaterial[];
  children?: TestModel[];
}

export interface TestScene {
  version?: number;
  upAxis?: number;
  unitScaleFactor?: number;
  defaultCamera?: string;
  /** store arrays uncompressed */
  raw?: boolean;
  /** extra objects (e.g. a Skin deformer) */
  extraObjects?: WNode[];
  models: TestModel[];
}

const P = (name: string, type: string, values: WValue[]): WNode => node('P', [S(name), S(type), S(''), S(type === 'enum' || type === 'int' ? '' : 'A'), ...values]);

function layerNode(element: string, dataName: string, indexName: string, l: TestLayer, raw: boolean): WNode {
  const children = [
    node('Version', [I(101)]),
    node('Name', [S('')]),
    node('MappingInformationType', [S(l.mapping)]),
    node('ReferenceInformationType', [S(l.reference)]),
    node(dataName, [arrD(l.data, raw)]),
  ];
  if (l.index) children.push(node(indexName, [arrI(l.index, raw)]));
  return node(element, [I(0)], children);
}

/** A complete FBX 7 document (top-level nodes) for the described scene. Ids start at 1000 and count up. */
export function sceneNodes(scene: TestScene): WNode[] {
  const raw = !!scene.raw;
  const version = scene.version ?? 7400;
  const objects: WNode[] = [...(scene.extraObjects ?? [])];
  const connections: WNode[] = [];
  let nextId = 1000n;
  const geometryOf = new Map<string, bigint>();
  const connect = (child: bigint, parent: bigint, prop?: string) =>
    connections.push(node('C', prop ? [S('OP'), L(child), L(parent), S(prop)] : [S('OO'), L(child), L(parent)]));

  const addModel = (m: TestModel, parent: bigint) => {
    const id = nextId++;
    const p70: WNode[] = [];
    for (const [k, v] of Object.entries(m.props ?? {})) {
      if (Array.isArray(v)) p70.push(P(k, k.startsWith('Lcl') ? k : 'Vector3D', v.map(D)));
      else p70.push(P(k, 'enum', [I(v)]));
    }
    objects.push(
      node('Model', [L(id), S(`${m.name}\x00\x01Model`), S(m.type ?? (m.mesh || m.meshOf ? 'Mesh' : 'Null'))], [
        node('Version', [I(232)]),
        node('Properties70', [], p70),
        node('Shading', [C(true)]),
        node('Culling', [S('CullingOff')]),
      ]),
    );
    connect(id, parent);
    if (m.mesh) {
      const g = nextId++;
      const mesh = m.mesh;
      const pvi: number[] = [];
      for (const poly of mesh.polygons) poly.forEach((v, i) => pvi.push(i === poly.length - 1 ? ~v : v));
      const children: WNode[] = [node('Vertices', [arrD(mesh.vertices, raw)]), node('PolygonVertexIndex', [arrI(pvi, raw)]), node('GeometryVersion', [I(124)])];
      const layers: WNode[] = [];
      if (mesh.normals) {
        children.push(layerNode('LayerElementNormal', 'Normals', 'NormalsIndex', mesh.normals, raw));
        layers.push(node('LayerElement', [], [node('Type', [S('LayerElementNormal')]), node('TypedIndex', [I(0)])]));
      }
      if (mesh.uvs) {
        children.push(layerNode('LayerElementUV', 'UV', 'UVIndex', mesh.uvs, raw));
        layers.push(node('LayerElement', [], [node('Type', [S('LayerElementUV')]), node('TypedIndex', [I(0)])]));
      }
      if (mesh.colors) {
        children.push(layerNode('LayerElementColor', 'Colors', 'ColorIndex', mesh.colors, raw));
        layers.push(node('LayerElement', [], [node('Type', [S('LayerElementColor')]), node('TypedIndex', [I(0)])]));
      }
      if (mesh.materials) {
        children.push(
          node('LayerElementMaterial', [I(0)], [
            node('Version', [I(101)]),
            node('Name', [S('')]),
            node('MappingInformationType', [S(mesh.materials.mapping)]),
            node('ReferenceInformationType', [S('IndexToDirect')]),
            node('Materials', [arrI(mesh.materials.data, raw)]),
          ]),
        );
        layers.push(node('LayerElement', [], [node('Type', [S('LayerElementMaterial')]), node('TypedIndex', [I(0)])]));
      }
      children.push(node('Layer', [I(0)], [node('Version', [I(100)]), ...layers]));
      objects.push(node('Geometry', [L(g), S(`${mesh.name ?? m.name}\x00\x01Geometry`), S('Mesh')], children));
      connect(g, id);
      geometryOf.set(m.name, g);
    } else if (m.meshOf) {
      connect(geometryOf.get(m.meshOf)!, id);
    }
    for (const mat of m.materials ?? []) {
      const mid = nextId++;
      const c = mat.color ?? [0.8, 0.8, 0.8];
      objects.push(
        node('Material', [L(mid), S(`${mat.name}\x00\x01Material`), S('')], [
          node('Version', [I(102)]),
          node('ShadingModel', [S('phong')]),
          node('MultiLayer', [I(0)]),
          node('Properties70', [], [P('DiffuseColor', 'Color', c.map(D)), P('Opacity', 'double', [D(mat.opacity ?? 1)])]),
        ]),
      );
      connect(mid, id);
      if (mat.texture) {
        const tid = nextId++;
        const vid = nextId++;
        const base = mat.texture.fileName.split(/[\\/]/).pop()!;
        objects.push(
          node('Video', [L(vid), S(`${base}\x00\x01Video`), S('Clip')], [
            node('Type', [S('Clip')]),
            node('Properties70', [], [P('Path', 'KString', [S(mat.texture.fileName)])]),
            node('Filename', [S(mat.texture.fileName)]),
            node('RelativeFilename', [S(base)]),
            ...(mat.texture.content ? [node('Content', [R(mat.texture.content)])] : []),
          ]),
          node('Texture', [L(tid), S(`${base}\x00\x01Texture`), S('')], [
            node('Type', [S('TextureVideoClip')]),
            node('FileName', [S(mat.texture.fileName)]),
            node('RelativeFilename', [S(base)]),
          ]),
        );
        connect(vid, tid);
        connect(tid, mid, 'DiffuseColor');
      }
    }
    for (const c of m.children ?? []) addModel(c, id);
  };
  for (const m of scene.models) addModel(m, 0n);

  const globals: WNode[] = [P('UpAxis', 'int', [I(scene.upAxis ?? 1)]), P('UpAxisSign', 'int', [I(1)]), P('UnitScaleFactor', 'double', [D(scene.unitScaleFactor ?? 1)])];
  if (scene.defaultCamera) globals.push(P('DefaultCamera', 'KString', [S(scene.defaultCamera)]));
  return [
    node('FBXHeaderExtension', [], [node('FBXHeaderVersion', [I(1003)]), node('FBXVersion', [I(version)]), node('Creator', [S('fbx-writer (tests)')])]),
    node('GlobalSettings', [], [node('Version', [I(1000)]), node('Properties70', [], globals)]),
    node('Objects', [], objects),
    node('Connections', [], connections),
  ];
}

export function sceneFile(scene: TestScene, format: 'binary' | 'ascii' = 'binary'): Uint8Array<ArrayBuffer> {
  const nodes = sceneNodes(scene);
  return format === 'binary' ? writeBinaryFbx(nodes, scene.version ?? 7400) : writeAsciiFbx(nodes, scene.version ?? 7400);
}

/** A unit cube (corner at the origin) as 6 quads with outward winding. */
export function cubeMesh(name = 'Cube', size = 1): TestMesh {
  const s = size;
  return {
    name,
    vertices: [0, 0, 0, s, 0, 0, s, s, 0, 0, s, 0, 0, 0, s, s, 0, s, s, s, s, 0, s, s],
    polygons: [
      [0, 3, 2, 1], // z = 0, facing −z
      [4, 5, 6, 7], // z = s
      [0, 1, 5, 4], // y = 0
      [2, 3, 7, 6], // y = s
      [1, 2, 6, 5], // x = s
      [0, 4, 7, 3], // x = 0
    ],
  };
}
