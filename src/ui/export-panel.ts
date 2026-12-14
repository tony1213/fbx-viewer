import type { NamedUnit } from '../core/units';
import { download } from '../viewer/export';
import { collect, exportJob, exportMatrix, FORMAT_INFO, heatExportable, writeModel, type ExportFormat, type ExportSettings, type ExportUp } from '../viewer/model-export';
import type { Model } from '../viewer/model';
import type { Viewer } from '../viewer/viewer';
import { $, esc, fmtInt, fmtSeconds, fmtSize } from './dom';

export interface ExportHost {
  toast(message: string, kind: 'error' | 'info', timeout?: number): void;
  syncToolbar(): void;
}

const STORE = 'fbx-viewer:export';

/** 导出: the shown meshes as they are now (edits and placement applied), in GLB, STL, PLY or OBJ. */
export class ExportPanel {
  open = false;
  private model: Model | null = null;
  private busy = false;
  private cancelled = false;
  private settings: ExportSettings = { format: 'glb', unit: 'mm', up: 'keep', colors: true, heat: false };

  private readonly el = {
    card: $('#export-card'),
    format: $('#export-format'),
    note: $('#export-note'),
    unitRow: $('#export-unit-row'),
    unit: $<HTMLSelectElement>('#export-unit'),
    upRow: $('#export-up-row'),
    up: $<HTMLSelectElement>('#export-up'),
    colorsRow: $('#export-colors-row'),
    colors: $<HTMLInputElement>('#export-colors'),
    heatRow: $('#export-heat-row'),
    heat: $<HTMLInputElement>('#export-heat'),
    heatLabel: $('#export-heat-label'),
    heatNote: $('#export-heat-note'),
    summary: $('#export-summary'),
    run: $<HTMLButtonElement>('#export-run'),
    cancel: $<HTMLButtonElement>('#export-cancel'),
    status: $('#export-status'),
  };

  constructor(
    private readonly viewer: Viewer,
    private readonly host: ExportHost,
  ) {
    try {
      Object.assign(this.settings, JSON.parse(localStorage.getItem(STORE) ?? '{}'));
    } catch {
      /* defaults */
    }
    this.el.format.addEventListener('click', (e) => {
      const b = (e.target as Element).closest<HTMLElement>('[data-format]');
      if (b) this.set({ format: b.dataset.format as ExportFormat });
    });
    this.el.unit.addEventListener('change', () => this.set({ unit: this.el.unit.value as NamedUnit }));
    this.el.up.addEventListener('change', () => this.set({ up: this.el.up.value as ExportUp }));
    this.el.colors.addEventListener('change', () => this.set({ colors: this.el.colors.checked }));
    this.el.heat.addEventListener('change', () => this.set({ heat: this.el.heat.checked }));
  }

  private set(change: Partial<ExportSettings>): void {
    Object.assign(this.settings, change);
    localStorage.setItem(STORE, JSON.stringify(this.settings));
    this.render();
  }

  setModel(model: Model | null): void {
    this.cancelled = true;
    this.model = model;
    this.el.status.innerHTML = '';
    this.render();
  }

  toggle(): void {
    this.open = !this.open;
    this.render();
    this.host.syncToolbar();
  }

  runAction(action: string): boolean {
    switch (action) {
      case 'export':
        this.toggle();
        return true;
      case 'export-run':
        void this.run();
        return true;
      case 'export-cancel':
        this.cancelled = true;
        return true;
    }
    return false;
  }

  /** Meshes, edits or placement changed. */
  render(): void {
    const model = this.model;
    this.el.card.hidden = !this.open || !model;
    if (!model) return;
    const s = this.settings;
    const glb = s.format === 'glb';
    this.el.format.querySelectorAll<HTMLElement>('[data-format]').forEach((b) => b.classList.toggle('active', b.dataset.format === s.format));
    this.el.note.textContent = FORMAT_INFO[s.format].note;
    this.el.unitRow.hidden = glb;
    this.el.upRow.hidden = glb;
    this.el.unit.value = s.unit;
    this.el.up.value = s.up;
    const hasColors = model.geometries.some((e) => e.data.color);
    // a heat map on screen: its colours can take the place of the file's
    const heatShown = model.heatOn && s.format !== 'stl';
    const heat = s.heat && heatExportable(model, s);
    this.el.heatRow.hidden = !heatShown;
    this.el.heat.disabled = !heatExportable(model, s);
    this.el.heat.checked = heat;
    this.el.heatLabel.textContent = `${HEAT_NAME[model.heatKind ?? 'thickness']}热力图的颜色作顶点色`;
    this.el.heatNote.hidden = !heatShown || heatExportable(model, s);
    this.el.colorsRow.hidden = s.format === 'stl' || !hasColors || heat;
    this.el.colors.checked = s.colors;
    const recs = model.recordsUnder(model.tree, true).filter((r) => r.entry.data.index.length);
    const tris = recs.reduce((n, r) => n + r.entry.data.stats.triangles, 0);
    const verts = recs.reduce((n, r) => n + r.entry.data.stats.vertices, 0);
    const size = estimate(s, verts, tris, (hasColors && s.colors) || heat);
    const state = [model.edited ? '已编辑的网格' : '', model.transformed ? '含变换' : ''].filter(Boolean).join('，');
    this.el.summary.innerHTML = recs.length
      ? `<p>${fmtInt(recs.length)} 个网格 · ${fmtInt(tris)} 面${state ? `（${state}）` : ''} · 约 ${fmtSize(size)}</p>${
          recs.length < model.records.length ? '<p class="muted">隐藏的网格不导出。</p>' : ''
        }`
      : '<p class="muted">没有显示中的网格可以导出。</p>';
    this.el.run.disabled = this.busy || !recs.length;
    this.el.cancel.hidden = !this.busy;
  }

  private async run(): Promise<void> {
    const model = this.model;
    if (!model || this.busy) return;
    const s = { ...this.settings };
    const heat = s.heat && heatExportable(model, s) ? model.heatKind : null;
    this.busy = true;
    this.cancelled = false;
    this.render();
    const start = performance.now();
    const show = (p: number) =>
      (this.el.status.innerHTML = `<div>正在写入 ${s.format.toUpperCase()}… ${Math.round(p * 100)}% <span class="muted">已用 ${fmtSeconds(performance.now() - start)}</span></div><div class="progress"><div class="progress-bar" style="width:${(p * 100).toFixed(1)}%"></div></div>`);
    show(0);
    try {
      const job = await exportJob(model, exportMatrix(model, this.viewer.upAxis, s), s);
      const out = writeModel(job, s);
      const info = FORMAT_INFO[s.format];
      const blob = await collect(out, info.mime, show, () => this.cancelled || this.model !== model);
      if (!blob) {
        this.el.status.innerHTML = '<span class="warn">已取消</span>';
        return;
      }
      const base = model.fileName.replace(/\.[^.]+$/, '') || 'model';
      const suffix = (model.edited ? `-${fmtShort(model.totals.triangles)}面` : '') + (heat ? `-${HEAT_NAME[heat]}` : '');
      download(blob, `${base}${suffix}.${info.ext}`);
      const what = heat ? `（${HEAT_NAME[heat]}热力图作顶点色）` : '';
      this.el.status.innerHTML = `<span class="ok">已导出 ${esc(s.format.toUpperCase())}${what}：${fmtSize(blob.size)}（${fmtSeconds(performance.now() - start)}），浏览器开始下载。</span>`;
    } catch (e) {
      const memory = e instanceof RangeError || (e instanceof Error && /memory|allocation/i.test(e.message));
      this.el.status.innerHTML = '';
      this.host.toast(memory ? '浏览器内存不足，没能导出。可以先减面再导出。' : e instanceof Error ? e.message : String(e), 'error');
    } finally {
      this.busy = false;
      this.render();
    }
  }
}

const HEAT_NAME = { thickness: '厚度', deviation: '偏差', curvature: '曲率', draft: '拔模角' } as const;

/** File size before writing (OBJ roughly). */
function estimate(s: ExportSettings, verts: number, tris: number, colors: boolean): number {
  switch (s.format) {
    case 'stl':
      return 84 + tris * 50;
    case 'ply':
      return verts * (24 + (colors ? 3 : 0)) + tris * 13;
    case 'glb':
      return verts * (24 + (colors ? 8 : 0)) + tris * 12;
    case 'obj':
      return verts * (56 + (colors ? 18 : 0)) + tris * 32;
  }
}

/** 499976 → "50万", 1200 → "1200" */
const fmtShort = (n: number) => (n >= 10_000 ? `${Math.round(n / 10_000)}万` : String(n));
