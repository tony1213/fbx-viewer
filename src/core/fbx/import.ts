import { decodeArray } from './arrays';
import { isAsciiFbx, parseAsciiFbx } from './ascii';
import { isBinaryFbx, parseBinaryFbx } from './binary';
import { convertGeometry, type MeshData } from './geometry';
import { buildScene, countOf, readMaterials, unsupportedFeatures, type FbxScene, type GlobalInfo, type MaterialData, type TextureData } from './scene';
import { FbxError, type FbxDocument } from './types';

export interface SceneNodeData {
  id: string;
  name: string;
  /** FBX model subtype: Mesh, Null, LimbNode, Camera, Light, … */
  kind: string;
  /** index of the parent in ImportResult.nodes, −1 for top-level nodes */
  parent: number;
  /** transform relative to the parent, column-major */
  matrix: number[];
  /** meshes this node draws (indices into ImportResult.meshes) */
  meshes: number[];
  /** the node's material slots (indices into ImportResult.materials, −1 when missing) */
  materials: number[];
  visible: boolean;
}

export interface ImportStats {
  vertices: number;
  triangles: number;
  polygons: number;
  /** distinct geometries */
  meshes: number;
  /** mesh nodes (a geometry can be drawn by several nodes) */
  meshNodes: number;
  nodes: number;
  materials: number;
  textures: number;
  embeddedTextures: number;
  cameras: number;
  lights: number;
  bones: number;
  blendShapes: number;
  animationCurves: number;
  parseMs: number;
  geometryMs: number;
}

export interface ImportResult {
  version: number;
  binary: boolean;
  creator: string;
  application: string;
  global: GlobalInfo;
  nodes: SceneNodeData[];
  meshes: MeshData[];
  materials: MaterialData[];
  textures: TextureData[];
  stats: ImportStats;
  /** content the static viewer does not show (骨骼蒙皮, BlendShape 表情, 动画) */
  unsupported: string[];
  warnings: string[];
}

export type ImportStage = 'parse' | 'geometry' | 'build';

export interface ImportProgress {
  stage: ImportStage;
  /** 0..1 within the geometry stage */
  fraction?: number;
  /** sub-step, e.g. 'normals' */
  detail?: string;
}

/** Reads the node tree of a binary or ASCII FBX file. */
export function readFbx(bytes: Uint8Array<ArrayBuffer>): FbxDocument {
  if (isBinaryFbx(bytes)) return parseBinaryFbx(bytes);
  if (isAsciiFbx(bytes)) return parseAsciiFbx(bytes);
  throw new FbxError('这不是 FBX 文件（文件头既不是二进制 FBX，也不是 ASCII FBX）。');
}

/** Rough share of a geometry's conversion time spent before each sub-step (an 11.7 M-triangle sculpt). */
const STEP_PROGRESS: Record<string, number> = {
  vertices: 0,
  index: 0.18,
  attributes: 0.38,
  triangles: 0.4,
  split: 0.42,
  positions: 0.45,
  normals: 0.5,
  colors: 0.72,
  groups: 0.92,
  metrics: 0.93,
};

/**
 * Parses an FBX file and converts every mesh geometry. Runs in a worker in the app and directly in Node tests.
 * Skinning, blend shapes and animation are not evaluated: meshes are shown in their stored (bind) pose.
 */
export async function importFbx(bytes: Uint8Array<ArrayBuffer>, onProgress?: (p: ImportProgress) => void): Promise<ImportResult> {
  const t0 = performance.now();
  onProgress?.({ stage: 'parse' });
  const doc = readFbx(bytes);
  const scene = buildScene(doc);
  const parseMs = performance.now() - t0;

  const { materials, textures, materialIndex } = readMaterials(scene);
  const warnings: string[] = [];

  // distinct geometries, in the order their first model appears
  const geometryOrder: string[] = [];
  const firstModel = new Map<string, FbxScene['models'][number]>();
  for (const m of scene.models) {
    for (const g of m.geometryIds) {
      if (firstModel.has(g)) continue;
      firstModel.set(g, m);
      geometryOrder.push(g);
    }
  }

  const t1 = performance.now();
  const meshes: MeshData[] = [];
  const meshOf = new Map<string, number>();
  const decode = (a: Parameters<typeof decodeArray>[1]) => decodeArray(doc, a);
  for (let gi = 0; gi < geometryOrder.length; gi++) {
    const id = geometryOrder[gi];
    const obj = scene.objects.get(id)!;
    const model = firstModel.get(id)!;
    onProgress?.({ stage: 'geometry', fraction: gi / geometryOrder.length });
    const mesh = await convertGeometry(id, obj.name || model.name, obj.node, {
      decode,
      geometric: model.geometric,
      onStage: (detail) =>
        onProgress?.({ stage: 'geometry', detail, fraction: (gi + (STEP_PROGRESS[detail] ?? 0)) / geometryOrder.length }),
    });
    if (!mesh) continue;
    for (const w of mesh.warnings) warnings.push(`${mesh.name}：${w}`);
    meshOf.set(id, meshes.length);
    meshes.push(mesh);
  }
  const geometryMs = performance.now() - t1;
  onProgress?.({ stage: 'build' });

  const nodeIndex = new Map<string, number>();
  const nodes: SceneNodeData[] = scene.models.map((m, i) => {
    nodeIndex.set(m.id, i);
    return {
      id: m.id,
      name: m.name,
      kind: m.subtype,
      parent: -1,
      matrix: m.local.toArray(),
      meshes: m.geometryIds.filter((g) => meshOf.has(g)).map((g) => meshOf.get(g)!),
      materials: m.materialIds.map((id) => materialIndex.get(id) ?? -1),
      visible: m.visible,
    };
  });
  scene.models.forEach((m, i) => (nodes[i].parent = m.parent ? nodeIndex.get(m.parent.id)! : -1));

  let vertices = 0;
  let triangles = 0;
  let polygons = 0;
  let meshNodes = 0;
  for (const n of nodes) {
    if (!n.meshes.length) continue;
    meshNodes++;
    for (const mi of n.meshes) {
      vertices += meshes[mi].stats.vertices;
      triangles += meshes[mi].stats.triangles;
      polygons += meshes[mi].stats.polygons;
    }
  }

  if (!meshes.length) warnings.push('文件中没有可显示的网格');
  return {
    version: doc.version,
    binary: doc.binary,
    creator: scene.creator,
    application: scene.application,
    global: scene.global,
    nodes,
    meshes,
    materials,
    textures,
    stats: {
      vertices,
      triangles,
      polygons,
      meshes: meshes.length,
      meshNodes,
      nodes: nodes.length,
      materials: materials.length,
      textures: textures.length,
      embeddedTextures: textures.filter((t) => t.content).length,
      cameras: countOf(scene, 'Model', 'Camera'),
      lights: countOf(scene, 'Model', 'Light'),
      bones: countOf(scene, 'Model', 'LimbNode'),
      blendShapes: countOf(scene, 'Deformer', 'BlendShapeChannel'),
      animationCurves: countOf(scene, 'AnimationCurve'),
      parseMs,
      geometryMs,
    },
    unsupported: unsupportedFeatures(scene),
    warnings,
  };
}

/** Every transferable buffer of an import result (worker → main thread without copying). */
export function transferablesOf(result: ImportResult): ArrayBuffer[] {
  const out = new Set<ArrayBuffer>();
  for (const m of result.meshes) {
    for (const a of [m.position, m.normal, m.color, m.uv, m.index, m.weld]) if (a) out.add(a.buffer);
  }
  for (const t of result.textures) if (t.content) out.add(t.content.buffer);
  return [...out];
}
