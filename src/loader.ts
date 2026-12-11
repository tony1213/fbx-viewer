import type { ImportResult } from './core/fbx/import';
import type { ImportRequest, Stage, StageInfo, WorkerResponse } from './worker/protocol';

export class CancelledError extends Error {
  constructor() {
    super('已取消');
    this.name = 'CancelledError';
  }
}

export const ACCEPTED_EXTENSIONS = ['.fbx'];

/** Parses FBX files in a fresh worker per file; the worker (and its copy of the file) is gone when the result arrives. */
export class ModelLoader {
  private worker: Worker | null = null;
  private rejectCurrent: ((e: Error) => void) | null = null;

  /** `source`: a File (read inside the worker, no copy here) or downloaded bytes (transferred). */
  load(source: Blob | ArrayBuffer, onStage: (stage: Stage, info: StageInfo) => void): Promise<ImportResult> {
    this.cancel();
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./worker/fbx.worker.ts', import.meta.url), { type: 'module', name: 'fbx' });
      this.worker = worker;
      this.rejectCurrent = reject;
      const finish = () => {
        worker.terminate();
        if (this.worker === worker) {
          this.worker = null;
          this.rejectCurrent = null;
        }
      };
      worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
        const msg = ev.data;
        if (msg.type === 'stage') {
          onStage(msg.stage, { progress: msg.progress, detail: msg.detail });
        } else if (msg.type === 'result') {
          finish();
          resolve(msg.result);
        } else {
          finish();
          reject(new Error(msg.message));
        }
      };
      worker.onerror = (ev) => {
        ev.preventDefault();
        finish();
        reject(new Error(ev.message ? `解析出错：${ev.message}` : '解析程序加载失败。'));
      };
      const req: ImportRequest = { type: 'import', source };
      worker.postMessage(req, source instanceof ArrayBuffer ? [source] : []);
    });
  }

  get busy(): boolean {
    return this.worker !== null;
  }

  cancel(): void {
    if (!this.worker) return;
    this.worker.terminate();
    this.worker = null;
    const reject = this.rejectCurrent;
    this.rejectCurrent = null;
    reject?.(new CancelledError());
  }
}
