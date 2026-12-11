import * as THREE from 'three';
import type { ImportResult } from './fbx/import';
import type { NamedUnit } from './units';

export const COMPARE_ACCEPT = '.fbx,.stl,.ply,.obj,.glb,.gltf';

/** A model file's meshes merged into one triangle mesh, in the file's frame and units. */
export interface CompareMesh {
  /** xyz relative to `center` */
  position: Float32Array<ArrayBuffer>;
  center: THREE.Vector3;
  normal: Float32Array<ArrayBuffer> | null;
  index: Uint32Array<ArrayBuffer>;
  triangles: number;
}

/**
 * Where the unit came from: the FBX settings, ZBrush's default (mm), the user's earlier choice for the file,
 * a note in the file (our own exports), glTF (metres), or a guess (mm).
 */
export type UnitSource = 'fbx' | 'zbrush' | 'saved' | 'note' | 'gltf' | 'guess';

/** Another version of the model, to measure the current one against. */
export interface CompareSource extends CompareMesh {
  name: string;
  format: string;
  unit: NamedUnit;
  unitSource: UnitSource;
}

interface Part {
  position: THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
  normal: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | null;
  index: ArrayLike<number> | null;
  matrix: THREE.Matrix4;
}

/** Our own STL / PLY / OBJ exports say their unit in a header line. */
const UNIT_NOTE = /(?:unit:\s*|单位：)(mm|cm|m|in|ft)(?![a-z])/i;

/** STL, PLY, OBJ and GLB files (FBX files go through the loader worker, then fbxMesh). */
export async function readMeshFile(name: string, file: Blob): Promise<CompareSource> {
  const ext = name.toLowerCase().split('.').pop() ?? '';
  if (ext === 'stl') {
    const buf = await file.arrayBuffer();
    const { STLLoader } = await import('three/addons/loaders/STLLoader.js');
    const g = new STLLoader().parse(buf);
    const head = new TextDecoder('latin1').decode(new Uint8Array(buf, 0, Math.min(200, buf.byteLength)));
    // STL normals are often missing or wrong: the faces' own winding decides inside and outside
    return withUnit(name, 'STL', merge([{ position: g.getAttribute('position'), normal: null, index: null, matrix: new THREE.Matrix4() }]), head);
  }
  if (ext === 'ply') {
    const buf = await file.arrayBuffer();
    const { PLYLoader } = await import('three/addons/loaders/PLYLoader.js');
    const g = new PLYLoader().parse(buf);
    const text = new TextDecoder('latin1').decode(new Uint8Array(buf, 0, Math.min(4096, buf.byteLength)));
    const head = text.slice(0, text.indexOf('end_header') + 1 || undefined);
    if (!g.index && g.getAttribute('position').count % 3) throw new Error('这个 PLY 文件里没有面，只有点，不能用来对比。');
    const part: Part = { position: g.getAttribute('position'), normal: g.getAttribute('normal') ?? null, index: g.index?.array ?? null, matrix: new THREE.Matrix4() };
    return withUnit(name, 'PLY', merge([part]), head);
  }
  if (ext === 'obj') {
    const text = await file.text();
    const { OBJLoader } = await import('three/addons/loaders/OBJLoader.js');
    const group = new OBJLoader().parse(text);
    return withUnit(name, 'OBJ', merge(sceneParts(group)), text.slice(0, 2000));
  }
  if (ext === 'glb' || ext === 'gltf') {
    const buf = await file.arrayBuffer();
    const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
    let gltf;
    try {
      gltf = await new GLTFLoader().parseAsync(buf, '');
    } catch (e) {
      throw new Error(`读取 ${ext.toUpperCase()} 失败${ext === 'gltf' ? '（引用外部文件的 glTF 请改用单文件的 GLB）' : ''}：${e instanceof Error ? e.message : e}`);
    }
    // glTF is in metres by definition
    return { name, format: ext.toUpperCase(), ...merge(sceneParts(gltf.scene)), unit: 'm', unitSource: 'gltf' };
  }
  throw new Error('对比模型只支持 FBX、STL、PLY、OBJ、GLB。');
}

function withUnit(name: string, format: string, m: CompareMesh, header: string): CompareSource {
  const note = UNIT_NOTE.exec(header);
  if (note) return { name, format, ...m, unit: note[1].toLowerCase() as NamedUnit, unitSource: 'note' };
  return { name, format, ...m, unit: 'mm', unitSource: 'guess' };
}

/** The meshes of an FBX import as one mesh, each placed by its node. */
export const fbxMesh = (r: ImportResult): CompareMesh => merge(fbxParts(r));

/** Meshes of an FBX import with their nodes' world matrices. */
function fbxParts(r: ImportResult): Part[] {
  const world: THREE.Matrix4[] = [];
  const worldOf = (i: number): THREE.Matrix4 => {
    if (world[i]) return world[i];
    const n = r.nodes[i];
    const local = new THREE.Matrix4().fromArray(n.matrix);
    world[i] = n.parent >= 0 ? worldOf(n.parent).clone().multiply(local) : local;
    return world[i];
  };
  const parts: Part[] = [];
  r.nodes.forEach((n, i) => {
    for (const mi of n.meshes) {
      const m = r.meshes[mi];
      if (!m.index.length) continue;
      const matrix = worldOf(i).clone().multiply(new THREE.Matrix4().makeTranslation(m.origin[0], m.origin[1], m.origin[2]));
      parts.push({ position: new THREE.BufferAttribute(m.position, 3), normal: m.normal ? new THREE.BufferAttribute(m.normal, 3) : null, index: m.index, matrix });
    }
  });
  if (!parts.length) throw new Error('对比文件里没有网格。');
  return parts;
}

/** The meshes of a three.js scene as one mesh (exported for tests). */
export const sceneMesh = (root: THREE.Object3D) => merge(sceneParts(root));

/** Meshes of a three.js scene (glTF, OBJ) with their world matrices. */
function sceneParts(root: THREE.Object3D): Part[] {
  root.updateMatrixWorld(true);
  const parts: Part[] = [];
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const g = mesh.geometry;
    const position = g.getAttribute('position');
    if (!position) return;
    parts.push({ position, normal: g.getAttribute('normal') ?? null, index: g.index?.array ?? null, matrix: mesh.matrixWorld.clone() });
  });
  if (!parts.length) throw new Error('对比文件里没有网格。');
  return parts;
}

/** All parts as one mesh, positions relative to the centre of its bounds (keeps float32 precise). */
function merge(parts: Part[]): CompareMesh {
  const v = new THREE.Vector3();
  const box = new THREE.Box3();
  let vertices = 0;
  let indices = 0;
  for (const p of parts) {
    const n = p.position.count;
    for (let i = 0; i < n; i++) box.expandByPoint(v.fromBufferAttribute(p.position, i).applyMatrix4(p.matrix));
    vertices += n;
    indices += p.index ? p.index.length - (p.index.length % 3) : n - (n % 3);
  }
  const center = box.isEmpty() ? new THREE.Vector3() : box.getCenter(new THREE.Vector3());
  const position = new Float32Array(vertices * 3);
  const withNormals = parts.every((p) => p.normal);
  const normal = withNormals ? new Float32Array(vertices * 3) : null;
  const index = new Uint32Array(indices);
  const nm = new THREE.Matrix3();
  let base = 0;
  let at = 0;
  for (const p of parts) {
    const n = p.position.count;
    nm.getNormalMatrix(p.matrix);
    for (let i = 0; i < n; i++) {
      v.fromBufferAttribute(p.position, i).applyMatrix4(p.matrix).sub(center);
      position[(base + i) * 3] = v.x;
      position[(base + i) * 3 + 1] = v.y;
      position[(base + i) * 3 + 2] = v.z;
      if (normal && p.normal) {
        v.fromBufferAttribute(p.normal, i).applyMatrix3(nm).normalize();
        normal[(base + i) * 3] = v.x;
        normal[(base + i) * 3 + 1] = v.y;
        normal[(base + i) * 3 + 2] = v.z;
      }
    }
    const count = p.index ? p.index.length - (p.index.length % 3) : n - (n % 3);
    // a mirroring matrix turns the faces inside out: wind them back
    const flip = p.matrix.determinant() < 0;
    for (let i = 0; i < count; i += 3) {
      const a = p.index ? p.index[i] : i;
      const b = p.index ? p.index[i + 1] : i + 1;
      const c = p.index ? p.index[i + 2] : i + 2;
      index[at++] = base + a;
      index[at++] = base + (flip ? c : b);
      index[at++] = base + (flip ? b : c);
    }
    base += n;
  }
  return { position, center, normal, index, triangles: indices / 3 };
}
