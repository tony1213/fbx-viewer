import type { SerializedBvh } from '../core/bvh';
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

export type Task = BvhTask | ProxyTask | EdgesTask;

export interface TaskResults {
  bvh: SerializedBvh;
  /** the proxy and its wireframe edges */
  proxy: Proxy & { edges: Uint32Array<ArrayBuffer> };
  edges: { pairs: Uint32Array<ArrayBuffer> };
}

export type TaskResponse = { type: 'progress'; progress: number } | { type: 'done'; result: unknown } | { type: 'error'; message: string };
