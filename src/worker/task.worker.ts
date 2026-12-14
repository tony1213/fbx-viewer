/// <reference lib="webworker" />
import { curvature } from '../core/analysis/curvature';
import { deviation } from '../core/analysis/deviation';
import { draft } from '../core/analysis/draft';
import { uniqueEdges } from '../core/analysis/edges';
import { despeckle } from '../core/analysis/heat';
import { thickness } from '../core/analysis/thickness';
import { analyzeTopology } from '../core/analysis/topology';
import { buildBvh, deserializeBvh } from '../core/bvh';
import { planRepair } from '../core/edit/repair';
import { simplifyChunk } from '../core/edit/simplify';
import { buildProxy } from '../core/lod';
import type { Task, TaskResponse } from './tasks';

const scope = self as unknown as Worker;
const post = (msg: TaskResponse, transfer: Transferable[] = []) => scope.postMessage(msg, transfer);

let lastProgress = 0;
const progress = (p: number) => {
  const now = performance.now();
  if (now - lastProgress < 100) return;
  lastProgress = now;
  post({ type: 'progress', progress: Math.min(1, p) });
};

/** The vertices a job covers: `vertices[from..to)`, or from..to themselves when there is no list. */
function rangeOf(vertices: Uint32Array | null, from: number, to: number): Uint32Array {
  if (vertices) return vertices.subarray(from, to);
  const out = new Uint32Array(to - from);
  for (let i = 0; i < out.length; i++) out[i] = from + i;
  return out;
}

async function run(task: Task): Promise<[unknown, Transferable[]]> {
  switch (task.kind) {
    case 'bvh': {
      const r = buildBvh(task.position, task.index, progress);
      return [r, [...r.roots, r.indirect.buffer]];
    }
    case 'proxy': {
      const p = await buildProxy(task.position, task.index, task.groups, task.targetTriangles);
      const edges = uniqueEdges(p.index, task.position.length / 3).pairs;
      return [{ ...p, edges }, [p.index.buffer, edges.buffer]];
    }
    case 'edges': {
      const { pairs } = uniqueEdges(task.index, task.vertexCount);
      return [{ pairs }, [pairs.buffer]];
    }
    case 'simplify': {
      const r = await simplifyChunk(task.chunk);
      return [r, [r.index.buffer]];
    }
    case 'topology': {
      const r = analyzeTopology(task.position, task.index, task.weld, progress);
      return [r, [r.borderLines.buffer, r.nonManifoldLines.buffer, r.flippedLines.buffer]];
    }
    case 'repair': {
      const r = planRepair(task.position, task.index, task.weld, task.options);
      return [r, r ? [r.drop.buffer] : []];
    }
    case 'thickness': {
      const bvh = deserializeBvh(task.position, task.index, task.bvh);
      const vertices = rangeOf(task.vertices, task.from, task.to);
      const values = thickness(bvh, task.position, task.normal, vertices, { near: task.near, far: task.far }, progress) as Float32Array<ArrayBuffer>;
      return [{ values }, [values.buffer]];
    }
    case 'curvature': {
      const queries = rangeOf(task.vertices, task.from, task.to);
      const report = { wider: 0, widest: 0 };
      const values = curvature(task.position, task.normal, queries, { radius: task.radius, edge: task.edge }, progress, report) as Float32Array<ArrayBuffer>;
      return [{ values, ...report }, [values.buffer]];
    }
    case 'draft': {
      const bvh = deserializeBvh(task.position, task.index, task.bvh);
      const queries = rangeOf(task.vertices, task.from, task.to);
      const values = draft(task.position, task.normal, bvh, queries, task.options, progress) as Float32Array<ArrayBuffer>;
      return [{ values }, [values.buffer]];
    }
    case 'despeckle': {
      const r = despeckle(task.values, task.index);
      const values = r.values as Float32Array<ArrayBuffer>;
      return [{ values, changed: r.changed }, [values.buffer]];
    }
    case 'deviation': {
      const bvh = deserializeBvh(task.position, task.index, task.bvh);
      const ref = { bvh, position: task.position, index: task.index, normal: task.normal };
      const values = deviation(ref, task.points, task.far, progress) as Float32Array<ArrayBuffer>;
      return [{ values }, [values.buffer]];
    }
  }
}

self.onmessage = async (ev: MessageEvent<Task>) => {
  try {
    const [result, transfer] = await run(ev.data);
    post({ type: 'done', result }, transfer);
  } catch (e) {
    const memory = e instanceof RangeError || (e instanceof Error && /memory/i.test(e.message));
    post({ type: 'error', message: memory ? '浏览器内存不足，后台计算未能完成。' : e instanceof Error ? e.message : String(e) });
  }
};
