import { labelPieces, weldedIndex } from '../analysis/topology';
import type { MeshData, MeshGroup } from '../fbx/geometry';
import { subsetMesh } from './mesh';

export interface PruneResult {
  data: MeshData;
  removedPieces: number;
  removedTriangles: number;
}

/**
 * Drops the connected pieces with fewer than `minTriangles` triangles (loose debris, floating shells). The largest
 * piece always stays. Null when no piece is that small.
 */
export function removeSmallPieces(src: MeshData, minTriangles: number): PruneResult | null {
  const { tri, n } = weldedIndex(src.index, src.weld, src.position.length / 3);
  const pieces = labelPieces(tri, n);
  let largest = 0;
  for (let c = 0; c < pieces.count; c++) largest = Math.max(largest, pieces.sizes[c]);
  const min = Math.min(minTriangles, largest);
  let removedPieces = 0;
  for (let c = 0; c < pieces.count; c++) if (pieces.sizes[c] < min) removedPieces++;
  if (!removedPieces) return null;
  const keep = new Uint32Array(src.index.length);
  const groups: MeshGroup[] = [];
  let k = 0;
  for (const g of src.groups) {
    const from = k;
    for (let i = g.start; i < g.start + g.count; i += 3) {
      if (pieces.sizes[pieces.of[i / 3]] < min) continue;
      keep[k++] = src.index[i];
      keep[k++] = src.index[i + 1];
      keep[k++] = src.index[i + 2];
    }
    if (k > from) groups.push({ start: from, count: k - from, material: g.material });
  }
  return { data: subsetMesh(src, keep.subarray(0, k), groups, true), removedPieces, removedTriangles: (src.index.length - k) / 3 };
}
