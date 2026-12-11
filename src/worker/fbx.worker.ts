/// <reference lib="webworker" />
import { importFbx, transferablesOf } from '../core/fbx/import';
import type { ImportRequest, Stage, WorkerResponse } from './protocol';

const scope = self as unknown as Worker;
const post = (msg: WorkerResponse, transfer: Transferable[] = []) => scope.postMessage(msg, transfer);

/** Reading memory errors as what they are: the browser tab ran out of memory. */
function messageOf(e: unknown): string {
  if (e instanceof RangeError && /allocation|memory|Array buffer/i.test(e.message)) {
    return '浏览器内存不足，无法打开这个文件。请关闭其他标签页后重试，或改用 64 位浏览器。';
  }
  return e instanceof Error ? e.message : String(e);
}

self.onmessage = async (ev: MessageEvent<ImportRequest>) => {
  try {
    post({ type: 'stage', stage: 'read' });
    const { source } = ev.data;
    const buffer = source instanceof ArrayBuffer ? source : await source.arrayBuffer();
    const result = await importFbx(new Uint8Array(buffer), (p) =>
      post({ type: 'stage', stage: p.stage as Stage, progress: p.fraction, detail: p.detail }),
    );
    post({ type: 'result', result }, transferablesOf(result));
  } catch (e) {
    post({ type: 'error', message: messageOf(e) });
  }
};
