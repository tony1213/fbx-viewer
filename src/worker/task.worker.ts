/// <reference lib="webworker" />
import { uniqueEdges } from '../core/analysis/edges';
import { buildBvh } from '../core/bvh';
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
