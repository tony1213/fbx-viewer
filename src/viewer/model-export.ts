import * as THREE from 'three';
import type { ExportJob, ExportMaterial, ExportOutput, ExportPart } from '../core/export/common';
import { writeGlb } from '../core/export/glb';
import { writeObj } from '../core/export/obj';
import { writePly } from '../core/export/ply';
import { writeStl } from '../core/export/stl';
import { MM_PER, type NamedUnit } from '../core/units';
import { heatVertexColors } from './heatmap';
import type { Model } from './model';
import { upVector, type UpAxis } from './viewer';

export type ExportFormat = 'glb' | 'stl' | 'ply' | 'obj';
/** keep: file coordinates; else the view's up axis is turned to +Y or +Z */
export type ExportUp = 'keep' | '+Y' | '+Z';

export interface ExportSettings {
  format: ExportFormat;
  unit: NamedUnit;
  up: ExportUp;
  colors: boolean;
  /** the shown heat map's colours as vertex colours, in place of the file's */
  heat: boolean;
}

/** Heat colours can be written: a heat map with values on the meshes themselves (not on their proxies only). */
export const heatExportable = (model: Model, s: ExportSettings) => s.format !== 'stl' && model.heatOn && !model.heatProxyOnly;

export const FORMAT_INFO: Record<ExportFormat, { ext: string; mime: string; note: string }> = {
  glb: { ext: 'glb', mime: 'model/gltf-binary', note: '网页、Blender、游戏引擎通用；带顶点色、材质和贴图。单位固定为米，+Y 朝上。' },
  stl: { ext: 'stl', mime: 'model/stl', note: '3D 打印和 CAD 常用；只有三角面，没有颜色。' },
  ply: { ext: 'ply', mime: 'application/octet-stream', note: '扫描与点云软件常用（MeshLab、CloudCompare）；带顶点色和法线，文件小。' },
  obj: { ext: 'obj', mime: 'text/plain', note: '几乎所有三维软件都能打开；文本格式，文件最大，顶点色写在 v 行里。' },
};

/** Digits after the point for OBJ coordinates: about a tenth of a micrometre. */
const OBJ_DECIMALS: Record<NamedUnit, number> = { mm: 4, cm: 5, m: 7, in: 6, ft: 7 };

/** Model coordinates → output: the chosen unit, and the up axis turned (GLB: metres, +Y up). */
export function exportMatrix(model: Model, viewUp: UpAxis, s: ExportSettings): THREE.Matrix4 {
  const unit = s.format === 'glb' ? 'm' : s.unit;
  const k = model.mm / MM_PER[unit];
  const m = new THREE.Matrix4().makeScale(k, k, k);
  const up = s.format === 'glb' ? '+Y' : s.up;
  if (up !== 'keep') {
    const q = new THREE.Quaternion().setFromUnitVectors(upVector(viewUp), up === '+Y' ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1));
    m.premultiply(new THREE.Matrix4().makeRotationFromQuaternion(q));
  }
  return m;
}

/** What gets written: the shown meshes as they are now (edits, placement), each as its node draws it. */
export async function exportJob(model: Model, matrix: THREE.Matrix4, s: ExportSettings): Promise<ExportJob> {
  model.root.updateMatrixWorld(true);
  const materials: ExportMaterial[] = [];
  const byKey = new Map<string, number>();
  const materialOf = async (fileIndex: number, vertexColors: boolean): Promise<number> => {
    const key = `${fileIndex}:${vertexColors}`;
    let i = byKey.get(key);
    if (i !== undefined) return i;
    const data = model.result.materials[fileIndex];
    // like the view: vertex colours are shown as they are, without the material's colour or texture
    let texture: Uint8Array | null = null;
    if (data && !vertexColors && data.maps.map !== undefined && s.format === 'glb') texture = await model.materials.textureBytes(data.maps.map);
    const color: [number, number, number] = vertexColors ? [1, 1, 1] : data ? data.color : [0.749, 0.769, 0.8];
    i = materials.push({ name: data?.name ?? 'default', color, opacity: data?.opacity ?? 1, texture }) - 1;
    byKey.set(key, i);
    return i;
  };
  const heat = s.heat && heatExportable(model, s);
  const parts: ExportPart[] = [];
  for (const rec of model.recordsUnder(model.tree, true)) {
    const d = rec.entry.data;
    if (!d.index.length) continue;
    const values = heat ? (rec.entry.geometry.getAttribute('heat') as THREE.BufferAttribute | undefined) : undefined;
    const heatColors = values && values.count * 3 === d.position.length ? heatVertexColors(values.array as Float32Array) : null;
    const vertexColors = heat || (s.colors && !!d.color);
    const groups = [];
    for (const g of d.groups) groups.push({ start: g.start, count: g.count, material: await materialOf(rec.slots[g.material] ?? -1, vertexColors) });
    parts.push({
      name: rec.node.label,
      position: d.position,
      normal: d.normal,
      color: heat ? heatColors : vertexColors ? d.color : null,
      uv: d.uv,
      index: d.index,
      groups,
      matrix: matrix.clone().multiply(rec.mesh.matrixWorld).elements,
    });
  }
  return { parts, materials, colors: s.colors || heat, unit: s.format === 'glb' ? 'm' : s.unit };
}

export function writeModel(job: ExportJob, s: ExportSettings): ExportOutput {
  switch (s.format) {
    case 'glb':
      return writeGlb(job);
    case 'stl':
      return writeStl(job);
    case 'ply':
      return writePly(job);
    case 'obj':
      return writeObj(job, OBJ_DECIMALS[s.unit]);
  }
}

/**
 * Collects a writer's pieces into a Blob, a few at a time so the page stays responsive; batches of 64 MB become Blobs
 * of their own (the browser keeps those outside the page's memory). Stops when `cancelled()` turns true: null.
 */
export async function collect(out: ExportOutput, type: string, onProgress: (p: number) => void, cancelled: () => boolean): Promise<Blob | null> {
  const blobs: Blob[] = [];
  let pending: Uint8Array<ArrayBuffer>[] = [];
  let pendingBytes = 0;
  let written = 0;
  let last = performance.now();
  for (const chunk of out.chunks) {
    pending.push(chunk);
    pendingBytes += chunk.length;
    written += chunk.length;
    if (pendingBytes >= 64 << 20) {
      blobs.push(new Blob(pending));
      pending = [];
      pendingBytes = 0;
    }
    if (performance.now() - last > 40) {
      onProgress(Math.min(1, written / Math.max(1, out.size)));
      await new Promise((r) => setTimeout(r, 0));
      if (cancelled()) return null;
      last = performance.now();
    }
  }
  blobs.push(new Blob(pending));
  onProgress(1);
  return new Blob(blobs, { type });
}
