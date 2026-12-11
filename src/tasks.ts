import { CancelledError } from './loader';
import type { Task, TaskResponse, TaskResults } from './worker/tasks';

export interface TaskHandle<T> {
  promise: Promise<T>;
  /** stops the worker; the promise rejects with CancelledError */
  cancel(): void;
}

/**
 * Runs a background job in a fresh worker that ends with the job. Arrays in `task` are copied (structured clone)
 * unless listed in `transfer`.
 */
export function runTask<T extends Task>(task: T, opts: { transfer?: Transferable[]; onProgress?: (p: number) => void } = {}): TaskHandle<TaskResults[T['kind']]> {
  type R = TaskResults[T['kind']];
  const worker = new Worker(new URL('./worker/task.worker.ts', import.meta.url), { type: 'module', name: task.kind });
  let settled = false;
  let rejectTask: (e: Error) => void = () => {};
  const promise = new Promise<R>((resolve, reject) => {
    rejectTask = reject;
    const finish = () => {
      settled = true;
      worker.terminate();
    };
    worker.onmessage = (ev: MessageEvent<TaskResponse>) => {
      const msg = ev.data;
      if (msg.type === 'progress') {
        opts.onProgress?.(msg.progress);
      } else if (msg.type === 'done') {
        finish();
        resolve(msg.result as R);
      } else {
        finish();
        reject(new Error(msg.message));
      }
    };
    worker.onerror = (ev) => {
      ev.preventDefault();
      finish();
      reject(new Error(ev.message ? `后台计算出错：${ev.message}` : '后台计算程序加载失败。'));
    };
  });
  worker.postMessage(task, opts.transfer ?? []);
  return {
    promise,
    cancel: () => {
      if (settled) return;
      settled = true;
      worker.terminate();
      rejectTask(new CancelledError());
    },
  };
}
