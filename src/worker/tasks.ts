import type { DraftOptions } from '../core/analysis/draft';
import type { TopologyReport } from '../core/analysis/topology';
import type { SerializedBvh } from '../core/bvh';
import type { RepairOptions, RepairPlan } from '../core/edit/repair';
import type { ChunkResult, SimplifyChunk } from '../core/edit/simplify';
import type { MeshGroup } from '../core/fbx/geometry';
import type { Proxy } from '../core/lod';

/** Jobs for task.worker: each runs in its own short-lived worker (WebAssembly memory never shrinks). */
export interface BvhTask {
  kind: 'bvh';
  position: Float32Array;
  index: Uint32Array;
}

export interface ProxyTask {
  kind: 'proxy';
  position: Float32Array;
  index: Uint32Array;
  groups: MeshGroup[];
  targetTriangles: number;
}

export interface EdgesTask {
  kind: 'edges';
  index: Uint32Array;
  vertexCount: number;
}

/** One piece of a mesh to simplify (see core/edit/simplify) */
export interface SimplifyTask {
  kind: 'simplify';
  chunk: SimplifyChunk;
}

/** Mesh check (core/analysis/topology). */
export interface TopologyTask {
  kind: 'topology';
  position: Float32Array;
  index: Uint32Array;
  weld: Uint32Array | null;
}

/** What a clean-up removes and fills (core/edit/repair); the mesh itself is rebuilt on the main thread. */
export interface RepairTask {
  kind: 'repair';
  position: Float32Array;
  index: Uint32Array;
  weld: Uint32Array | null;
  options: RepairOptions;
}

/** Wall thickness at vertices `vertices[from..to)` (or vertices from..to when null), see core/analysis/thickness. */
export interface ThicknessTask {
  kind: 'thickness';
  position: Float32Array;
  normal: Float32Array;
  index: Uint32Array;
  bvh: SerializedBvh;
  vertices: Uint32Array | null;
  from: number;
  to: number;
  near: number;
  far: number;
}

/** Signed distances of `points` to a reference surface (core/analysis/deviation). */
export interface DeviationTask {
  kind: 'deviation';
  points: Float32Array;
  position: Float32Array;
  index: Uint32Array;
  normal: Float32Array | null;
  bvh: SerializedBvh;
  far: number;
}

/** Principal curvatures at vertices `vertices[from..to)` (or from..to when null), see core/analysis/curvature. */
export interface CurvatureTask {
  kind: 'curvature';
  position: Float32Array;
  normal: Float32Array;
  vertices: Uint32Array | null;
  from: number;
  to: number;
  /** neighbourhood radius and the mesh's mean edge length (geometry units) */
  radius: number;
  edge: number;
}

/** Draft angles at vertices `vertices[from..to)` (or from..to when null), see core/analysis/draft. */
export interface DraftTask {
  kind: 'draft';
  position: Float32Array;
  normal: Float32Array;
  index: Uint32Array;
  bvh: SerializedBvh;
  vertices: Uint32Array | null;
  from: number;
  to: number;
  options: DraftOptions;
}

/** Isolated spikes taken out of per-vertex values (core/analysis/heat despeckle). */
export interface DespeckleTask {
  kind: 'despeckle';
  values: Float32Array;
  /** triangles over the vertices the values belong to */
  index: Uint32Array;
}

export type Task = BvhTask | ProxyTask | EdgesTask | SimplifyTask | TopologyTask | RepairTask | ThicknessTask | DeviationTask | CurvatureTask | DraftTask | DespeckleTask;

export interface TaskResults {
  bvh: SerializedBvh;
  /** the proxy and its wireframe edges */
  proxy: Proxy & { edges: Uint32Array<ArrayBuffer> };
  edges: { pairs: Uint32Array<ArrayBuffer> };
  simplify: ChunkResult;
  topology: TopologyReport;
  repair: RepairPlan | null;
  thickness: { values: Float32Array<ArrayBuffer> };
  deviation: { values: Float32Array<ArrayBuffer> };
  /** k1, k2 per vertex, interleaved; vertices fitted at a larger radius (a coarse part of the mesh), the largest one */
  curvature: { values: Float32Array<ArrayBuffer>; wider: number; widest: number };
  draft: { values: Float32Array<ArrayBuffer> };
  despeckle: { values: Float32Array<ArrayBuffer>; changed: number };
}

export type TaskResponse = { type: 'progress'; progress: number } | { type: 'done'; result: unknown } | { type: 'error'; message: string };
