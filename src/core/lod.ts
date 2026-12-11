import { MeshoptSimplifier } from 'meshoptimizer';
import type { MeshGroup } from './fbx/geometry';

export interface Proxy {
  /** triangles over the original vertices (the proxy shares the full mesh's vertex buffers) */
  index: Uint32Array<ArrayBuffer>;
  groups: MeshGroup[];
}

/**
 * A coarse stand-in drawn while the view moves: meshoptimizer's sloppy (vertex clustering) simplifier, per material
 * group, keeping only original vertices so normals and colours come for free.
 */
export async function buildProxy(position: Float32Array, index: Uint32Array, groups: MeshGroup[], targetTriangles: number): Promise<Proxy> {
  await MeshoptSimplifier.ready;
  const ratio = Math.min(1, targetTriangles / Math.max(1, index.length / 3));
  const parts: Uint32Array[] = [];
  const out: MeshGroup[] = [];
  let at = 0;
  for (const g of groups) {
    const src = index.subarray(g.start, g.start + g.count);
    const target = Math.min(src.length, Math.max(3, Math.round((g.count / 3) * ratio) * 3));
    const part = target < src.length ? MeshoptSimplifier.simplifySloppy(src, position, 3, null, target, 1)[0] : src.slice();
    parts.push(part);
    out.push({ start: at, count: part.length, material: g.material });
    at += part.length;
  }
  const result = new Uint32Array(at);
  at = 0;
  for (const p of parts) {
    result.set(p, at);
    at += p.length;
  }
  return { index: result, groups: out };
}
