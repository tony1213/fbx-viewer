import * as THREE from 'three';
import { cropMesh } from '../core/edit/crop';
import { subsetMesh } from '../core/edit/mesh';
import { chunkTransfer, simplifyMesh, type SimplifyChunk } from '../core/edit/simplify';
import type { MeshData } from '../core/fbx/geometry';
import { formatLength } from '../core/units';
import { CancelledError } from '../loader';
import { runTask, type TaskHandle } from '../tasks';
import type { GeometryEntry, Model } from '../viewer/model';
import type { SectionTool } from '../viewer/section';
import { upVector, type Viewer } from '../viewer/viewer';
import { $, esc, fmtInt, fmtSeconds } from './dom';

export interface ProcessHost {
  toast(message: string, kind: 'error' | 'info', timeout?: number): void;
  /** the meshes changed: derive BVHs and proxies again, refresh panels */
  afterEdit(): void;
  /** the placement changed */
  afterTransform(): void;
  section(): SectionTool | null;
  /** turn the section off (after cropping) */
  closeSection(): void;
  syncToolbar(): void;
  /** another panel works on the meshes (analysis): edits wait for it */
  otherBusy(): boolean;
}

const nextFrame = () => new Promise<void>((r) => setTimeout(r, 0));
const AXIS: Record<string, THREE.Vector3> = { x: new THREE.Vector3(1, 0, 0), y: new THREE.Vector3(0, 1, 0), z: new THREE.Vector3(0, 0, 1) };

/** 万 for big counts: 500000 → "50 万" */
const countLabel = (n: number) => (n >= 10_000 && n % 10_000 === 0 ? `${n / 10_000} 万` : fmtInt(n));

/** 网格处理: simplify, placement (centre / rotate / mirror / scale), crop by the section plane, undo. */
export class ProcessPanel {
  open = false;
  private model: Model | null = null;
  busy = false;
  private cancelled = false;
  private readonly handles = new Set<TaskHandle<unknown>>();
  private timer = 0;
  private restoreArmed = 0;

  private readonly el = {
    card: $('#process-card'),
    state: $('#edit-state'),
    undo: $<HTMLButtonElement>('#edit-undo'),
    restore: $<HTMLButtonElement>('#edit-restore'),
    target: $<HTMLInputElement>('#simplify-target'),
    presets: $('#simplify-presets'),
    colors: $<HTMLInputElement>('#simplify-colors'),
    border: $<HTMLInputElement>('#simplify-border'),
    run: $<HTMLButtonElement>('#simplify-run'),
    cancel: $<HTMLButtonElement>('#simplify-cancel'),
    status: $('#simplify-status'),
    scale: $<HTMLInputElement>('#xf-scale'),
    reset: $<HTMLButtonElement>('#xf-reset'),
    xfState: $('#xf-state'),
    cropHint: $('#crop-hint'),
    cropCap: $<HTMLInputElement>('#crop-cap'),
    cropRun: $<HTMLButtonElement>('#crop-run'),
  };

  constructor(
    private readonly viewer: Viewer,
    private readonly host: ProcessHost,
  ) {
    this.el.presets.addEventListener('click', (e) => {
      const b = (e.target as Element).closest<HTMLElement>('[data-target]');
      if (b) this.el.target.value = b.dataset.target!;
    });
    this.el.target.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void this.simplify();
    });
  }

  setModel(model: Model | null): void {
    this.cancel();
    this.disarmRestore();
    this.model = model;
    this.el.status.innerHTML = '';
    this.el.scale.value = '1';
    if (model) {
      const tris = this.shownTriangles();
      this.el.target.value = String(defaultTarget(tris));
    }
    this.render();
  }

  toggle(): void {
    this.open = !this.open;
    this.render();
    this.host.syncToolbar();
  }

  runAction(action: string, el: HTMLElement): boolean {
    switch (action) {
      case 'process':
        this.toggle();
        return true;
      case 'simplify':
        void this.simplify();
        return true;
      case 'simplify-cancel':
        this.cancel();
        return true;
      case 'edit-undo':
        this.undo();
        return true;
      case 'edit-restore':
        this.restore();
        return true;
      case 'crop':
        void this.crop();
        return true;
      case 'xf-center':
        this.center(false);
        return true;
      case 'xf-ground':
        this.center(true);
        return true;
      case 'xf-rot':
        this.aroundCenter(new THREE.Matrix4().makeRotationAxis(AXIS[el.dataset.axis!], THREE.MathUtils.degToRad(Number(el.dataset.deg))));
        return true;
      case 'xf-mirror': {
        const s = new THREE.Vector3(1, 1, 1).setComponent('xyz'.indexOf(el.dataset.axis!), -1);
        this.aroundCenter(new THREE.Matrix4().makeScale(s.x, s.y, s.z));
        return true;
      }
      case 'xf-scale': {
        const k = Number(this.el.scale.value);
        if (!(k > 0) || !Number.isFinite(k)) {
          this.host.toast('请输入大于 0 的倍数', 'error', 2500);
          return true;
        }
        if (k !== 1) this.aroundCenter(new THREE.Matrix4().makeScale(k, k, k));
        this.el.scale.value = '1';
        return true;
      }
      case 'xf-reset':
        this.model?.resetTransform();
        this.afterTransform();
        return true;
    }
    return false;
  }

  /** The section was switched or moved: the crop button depends on it. */
  render(): void {
    const model = this.model;
    this.el.card.hidden = !this.open || !model;
    if (!model) return;
    const h = model.history;
    this.el.undo.disabled = this.busy || !h.length;
    this.el.undo.title = h.length ? `撤销：${h[h.length - 1].label}` : '撤销上一次减面或裁切';
    this.el.restore.disabled = this.busy || !model.edited;
    const t = model.totals.triangles;
    const file = model.result.stats.triangles;
    this.el.state.innerHTML = model.edited
      ? `当前 <b>${fmtInt(t)}</b> 面（原始 ${fmtInt(file)}）· ${h.map((s) => esc(s.label)).join(' → ') || '已编辑'}`
      : '';
    // presets below the current count
    const shown = this.shownTriangles();
    const presets = [1_000_000, 500_000, 200_000, 100_000, 50_000, 20_000].filter((n) => n < shown * 0.9).slice(0, 4);
    const ratios = [0.5, 0.25, 0.1].map((r) => Math.round(shown * r)).filter((n) => n >= 4 && !presets.includes(n));
    this.el.presets.innerHTML = [
      ...presets.map((n) => `<button class="btn small" data-target="${n}">${countLabel(n)}</button>`),
      ...ratios.map((n, i) => `<button class="btn small" data-target="${n}" title="${fmtInt(n)} 面">${[50, 25, 10][i]}%</button>`),
    ].join('');
    this.el.colors.disabled = !model.geometries.some((e) => e.data.color);
    this.el.run.disabled = this.busy || this.host.otherBusy();
    this.el.cancel.hidden = !this.busy;
    this.el.reset.disabled = !model.transformed;
    this.el.xfState.textContent = model.transformed ? '已变换（导出时一并应用）' : '';
    const section = this.host.section();
    const on = !!section?.enabled;
    this.el.cropRun.disabled = this.busy || this.host.otherBusy() || !on || !model.bvhReady;
    this.el.cropHint.textContent = on
      ? '去掉剖切隐藏的一侧（用剖切面板里的「反向」换一侧）。'
      : '先打开剖切（C）选好方向和位置，再按剖切面裁掉一侧。';
  }

  // ---------------------------------------------------------------------------
  // simplify
  // ---------------------------------------------------------------------------

  /** Geometries of the shown meshes (each once). */
  private shownEntries(): GeometryEntry[] {
    const model = this.model;
    if (!model) return [];
    return [...new Set(model.recordsUnder(model.tree, true).map((r) => r.entry))].filter((e) => e.data.index.length);
  }

  private shownTriangles(): number {
    return this.shownEntries().reduce((s, e) => s + e.data.stats.triangles, 0);
  }

  private async simplify(): Promise<void> {
    const model = this.model;
    if (!model || this.busy || this.host.otherBusy()) return;
    const target = Math.round(Number(this.el.target.value));
    const entries = this.shownEntries();
    const total = entries.reduce((s, e) => s + e.data.stats.triangles, 0);
    if (!entries.length) return;
    if (!(target >= 4)) {
      this.host.toast('请输入目标面数', 'error', 2500);
      return;
    }
    if (target >= total) {
      this.host.toast(`目标面数（${fmtInt(target)}）不少于当前的 ${fmtInt(total)} 面，无需减面`, 'info', 3500);
      return;
    }
    const ratio = target / total;
    const keepColors = this.el.colors.checked;
    const lockBorder = this.el.border.checked;
    const concurrency = Math.max(1, Math.min(4, Math.floor((navigator.hardwareConcurrency || 2) / 2)));
    this.begin();
    const start = performance.now();
    let progress = 0;
    const show = () => this.progress(`正在减面… ${Math.round(progress * 100)}%`, progress, start);
    this.timer = window.setInterval(show, 250);
    show();
    await nextFrame();
    try {
      const changes = new Map<GeometryEntry, MeshData>();
      let error = 0;
      let done = 0;
      for (const e of entries) {
        const tris = e.data.stats.triangles;
        const t = Math.max(4, Math.round(tris * ratio));
        if (t < tris) {
          const run = (c: SimplifyChunk) => {
            const h = runTask({ kind: 'simplify', chunk: c }, { transfer: chunkTransfer(c) });
            this.handles.add(h);
            return h.promise.finally(() => this.handles.delete(h));
          };
          const r = await simplifyMesh(e.data, { targetTriangles: t, keepColors: keepColors && !!e.data.color, lockBorder }, run, concurrency, (p) => {
            progress = (done + p * tris) / total;
          });
          if (this.cancelled || this.model !== model) return;
          changes.set(e, subsetMesh(e.data, r.index, r.groups));
          error = Math.max(error, r.error);
        }
        done += tris;
      }
      if (!changes.size) return;
      const after = [...changes.values()].reduce((s, d) => s + d.stats.triangles, 0) + entries.filter((e) => !changes.has(e)).reduce((s, e) => s + e.data.stats.triangles, 0);
      model.applyEdit(`减面到 ${countLabel(target)} 面`, changes);
      this.host.afterEdit();
      const s = fmtSeconds(performance.now() - start);
      this.el.status.innerHTML = `<span class="ok">已减面：${fmtInt(total)} → <b>${fmtInt(after)}</b> 面，估计误差约 ${esc(formatLength(error * model.mm, 3))}（${s}）</span><div class="muted">绝大部分位置的偏差都在估计值以内，个别地方会超出；要量出实际偏差，可导出后在原模型上用「分析 › 版本对比」打开它。</div>`;
    } catch (e) {
      if (!(e instanceof CancelledError) && !this.cancelled) {
        this.el.status.innerHTML = '';
        this.host.toast(e instanceof Error ? e.message : String(e), 'error');
      }
    } finally {
      this.end();
    }
  }

  private begin(): void {
    this.busy = true;
    this.cancelled = false;
    this.render();
    this.host.syncToolbar();
  }

  private end(): void {
    window.clearInterval(this.timer);
    this.timer = 0;
    this.busy = false;
    if (this.cancelled) this.el.status.innerHTML = '<span class="warn">已取消</span>';
    this.render();
    this.host.syncToolbar();
  }

  private progress(text: string, p: number | null, start: number): void {
    this.el.status.innerHTML = `<div>${esc(text)} <span class="muted">已用 ${fmtSeconds(performance.now() - start)}</span></div>${
      p === null ? '' : `<div class="progress"><div class="progress-bar" style="width:${(Math.min(1, p) * 100).toFixed(1)}%"></div></div>`
    }`;
  }

  cancel(): void {
    if (!this.busy) return;
    this.cancelled = true;
    for (const h of this.handles) h.cancel();
    this.handles.clear();
  }

  // ---------------------------------------------------------------------------
  // undo, crop
  // ---------------------------------------------------------------------------

  private undo(): void {
    const model = this.model;
    if (!model || this.busy) return;
    const label = model.undo();
    if (!label) return;
    this.el.status.innerHTML = '';
    this.host.afterEdit();
    this.host.toast(`已撤销：${label}`, 'info', 2500);
  }

  /** every edit step is dropped: asks once more by changing the button's label for a few seconds */
  private restore(): void {
    const model = this.model;
    if (!model || this.busy || !model.edited) return;
    if (!this.restoreArmed) {
      this.el.restore.textContent = '确认恢复？';
      this.el.restore.classList.add('armed');
      this.restoreArmed = window.setTimeout(() => this.disarmRestore(), 3000);
      return;
    }
    this.disarmRestore();
    model.restoreFile();
    this.el.status.innerHTML = '';
    this.host.afterEdit();
    this.host.toast('已恢复为文件里的原始网格', 'info', 2500);
  }

  private disarmRestore(): void {
    window.clearTimeout(this.restoreArmed);
    this.restoreArmed = 0;
    this.el.restore.textContent = '恢复原始';
    this.el.restore.classList.remove('armed');
  }

  private async crop(): Promise<void> {
    const model = this.model;
    const section = this.host.section();
    if (!model || this.busy || this.host.otherBusy()) return;
    if (!section?.enabled) {
      this.host.toast('先打开剖切（C）并调整位置，再裁切', 'info', 3000);
      return;
    }
    const plane = section.plane.clone();
    model.root.updateMatrixWorld(true);
    this.begin();
    const start = performance.now();
    this.progress('正在裁切…', null, start);
    await nextFrame();
    try {
      const changes = new Map<GeometryEntry, MeshData>();
      let removed = 0;
      let capped = 0;
      let open = 0;
      let skipped = 0;
      for (const e of this.shownEntries()) {
        // the plane in the mesh's own coordinates; instances placed differently cannot share one cut
        const local = e.records.map((r) => plane.clone().applyMatrix4(r.mesh.matrixWorld.clone().invert()));
        if (local.some((p) => !p.normal.equals(local[0].normal) || Math.abs(p.constant - local[0].constant) > 1e-9 * (1 + Math.abs(p.constant)))) {
          skipped++;
          continue;
        }
        const r = cropMesh(e.data, { normal: local[0].normal.toArray(), constant: local[0].constant }, this.el.cropCap.checked);
        if (!r) continue;
        changes.set(e, r.data);
        removed += r.removed;
        capped += r.capped;
        open += r.open;
        await nextFrame();
      }
      if (!changes.size) {
        this.el.status.innerHTML = '';
        this.host.toast('剖切面没有切掉任何部分', 'info', 3000);
        return;
      }
      const left = this.shownEntries().reduce((s, e) => s + (changes.get(e) ?? e.data).stats.triangles, 0);
      if (!left) {
        this.el.status.innerHTML = '';
        this.host.toast('这样裁切后什么都不剩了。请勾选剖切面板里的「反向」换一侧。', 'error', 5000);
        return;
      }
      model.applyEdit('裁切', changes);
      this.host.closeSection();
      this.host.afterEdit();
      const notes = [`去掉 ${fmtInt(removed)} 个三角面`];
      if (this.el.cropCap.checked) notes.push(`封闭了 ${capped} 处切口`);
      if (open) notes.push(`${open} 处切口不闭合，没有封上（该处网格有洞或不是流形）`);
      if (skipped) notes.push(`${skipped} 个实例化的网格位置不同，未裁切`);
      this.el.status.innerHTML = `<span class="${open || skipped ? 'warn' : 'ok'}">已裁切：${notes.map(esc).join('，')}（${fmtSeconds(performance.now() - start)}）</span>`;
    } finally {
      this.end();
    }
  }

  // ---------------------------------------------------------------------------
  // placement
  // ---------------------------------------------------------------------------

  private shownBox(): THREE.Box3 {
    const model = this.model!;
    const box = model.boxOf(model.tree, true);
    return box.isEmpty() ? model.boxOf(model.tree, false) : box;
  }

  /** Bounding-box centre (or the middle of its bottom, along the view's up axis) to the origin. */
  private center(ground: boolean): void {
    const model = this.model;
    if (!model) return;
    const box = this.shownBox();
    if (box.isEmpty()) return;
    const p = box.getCenter(new THREE.Vector3());
    if (ground) {
      const up = upVector(this.viewer.upAxis);
      const a = Math.abs(up.x) > 0.5 ? 0 : Math.abs(up.y) > 0.5 ? 1 : 2;
      p.setComponent(a, up.getComponent(a) > 0 ? box.min.getComponent(a) : box.max.getComponent(a));
    }
    model.transform(new THREE.Matrix4().makeTranslation(-p.x, -p.y, -p.z));
    this.afterTransform(true);
  }

  /** Rotations, mirrors and scaling happen in place: about the centre of what is shown. */
  private aroundCenter(m: THREE.Matrix4): void {
    const model = this.model;
    if (!model) return;
    const c = this.shownBox().getCenter(new THREE.Vector3());
    model.transform(new THREE.Matrix4().makeTranslation(c.x, c.y, c.z).multiply(m).multiply(new THREE.Matrix4().makeTranslation(-c.x, -c.y, -c.z)));
    this.afterTransform();
  }

  private afterTransform(refit = false): void {
    this.host.afterTransform();
    if (refit) this.viewer.fit(this.shownBox());
    this.render();
  }
}

/** A first target: a twentieth of the triangles, rounded (600 000 for the 11.7 million-triangle sculpt). */
function defaultTarget(tris: number): number {
  if (tris <= 2000) return Math.max(4, Math.round(tris / 2));
  const t = tris / 20;
  const step = t >= 100_000 ? 100_000 : t >= 10_000 ? 10_000 : 1000;
  return Math.max(1000, Math.round(t / step) * step);
}
