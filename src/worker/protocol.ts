import type { ImportResult } from '../core/fbx/import';

/** read: the file into memory; parse: the node tree; geometry: converting meshes; build: the scene (main thread) */
export type Stage = 'read' | 'parse' | 'geometry' | 'build';

export interface StageInfo {
  /** 0..1 inside the stage */
  progress?: number;
  /** sub-step, e.g. 'normals' */
  detail?: string;
}

export interface ImportRequest {
  type: 'import';
  /** a local File (read inside the worker) or the bytes of a downloaded model (transferred) */
  source: Blob | ArrayBuffer;
}

export type WorkerResponse =
  | ({ type: 'stage'; stage: Stage } & StageInfo)
  | { type: 'result'; result: ImportResult }
  | { type: 'error'; message: string };
