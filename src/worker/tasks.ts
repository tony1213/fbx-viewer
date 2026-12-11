import type { SerializedBvh } from '../core/bvh';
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

export type Task = BvhTask | ProxyTask | EdgesTask | SimplifyTask;

export interface TaskResults {
  bvh: SerializedBvh;
  /** the proxy and its wireframe edges */
  proxy: Proxy & { edges: Uint32Array<ArrayBuffer> };
  edges: { pairs: Uint32Array<ArrayBuffer> };
  simplify: ChunkResult;
}

export type TaskResponse = { type: 'progress'; progress: number } | { type: 'done'; result: unknown } | { type: 'error'; message: string };
