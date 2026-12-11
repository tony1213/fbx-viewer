import type * as THREE from 'three';
import { formatArea, formatLength } from '../core/units';
import { download } from '../viewer/export';
import { LandmarkTool } from '../viewer/landmarks';
import { MeasureTool, type MeasureMode } from '../viewer/measure';
import type { Model } from '../viewer/model';
import { pick, snapToVertex, type PickHit } from '../viewer/picking';
import { ScreenOverlay } from '../viewer/screen-overlay';
import { AXIS_LABEL, SectionTool, type Axis } from '../viewer/section';
import type { Viewer } from '../viewer/viewer';
import { $, esc } from './dom';

/** Tools that take clicks on the model (the section is independent of them). */
export type ClickTool = 'measure' | 'landmarks';

export interface ToolsHost {
  toast(message: string, kind: 'error' | 'info', timeout?: number): void;
  /** the section changes how back faces are tinted */
  updateBackTint(): void;
  lookAt(point: THREE.Vector3): void;
  /** toolbar toggles */
  syncToolbar(): void;
}

const HINTS: Record<ClickTool | MeasureMode, string> = {
  distance: '直线距离：在模型上依次单击两点 · 按住 Shift 吸附到顶点 · Esc 取消',
  surface: '沿表面距离：依次单击两点，路径贴着表面走（像软尺） · Esc 取消',
  measure: '',
  landmarks: '标注：单击模型添加点 · 拖动圆点移动 · Delete 删除选中的点 · Esc 退出',
};

const OVERLAY_COLOR: Record<MeasureMode | 'landmarks', string> = { distance: '#ff6b00', surface: '#0091ea', landmarks: '#7c3aed' };

/** Measuring, sectioning and landmarks of the current model, with their panels. */
export class Tools {
  active: ClickTool | null = null;
  section: SectionTool | null = null;
  measure: MeasureTool | null = null;
  landmarks: LandmarkTool | null = null;

  private model: Model | null = null;
  private readonly overlay: ScreenOverlay;
  private hover: PickHit | null = null;
  private hoverSnapped = false;
  private pointer: { x: number; y: number; shift: boolean } | null = null;
  private moveRaf = 0;
  private clearArmed = 0;

  private readonly el = {
    viewport: $('#viewport'),
    hint: $('#tool-hint'),
    sectionPanel: $('#section-panel'),
    sectionAxis: $('#section-axis'),
    sectionRange: $<HTMLInputElement>('#section-range'),
    sectionValue: $<HTMLInputElement>('#section-value'),
    sectionFlip: $<HTMLInputElement>('#section-flip'),
    sectionShowPlane: $<HTMLInputElement>('#section-show-plane'),
    sectionStats: $('#section-stats'),
    measureCard: $('#measure-card'),
    measureMode: $('#measure-mode'),
    measureBox: $<HTMLInputElement>('#measure-box'),
    measureList: $('#measure-list'),
    landmarkCard: $('#landmark-card'),
    landmarkList: $('#landmark-list'),
    landmarkFile: $<HTMLInputElement>('#landmark-file'),
    landmarkClear: $<HTMLButtonElement>('[data-action="landmark-clear"]'),
  };

  constructor(
    private readonly viewer: Viewer,
    private readonly host: ToolsHost,
  ) {
    this.overlay = new ScreenOverlay(viewer.container);
    viewer.afterRender.add(() => {
      // the point under the cursor is stale once the view moved
      if (viewer.moving) this.hover = null;
      this.updateOverlay();
    });
    this.bindSection();
    this.bindMeasure();
    this.bindLandmarks();
  }

  /** The kept side of the section, for picking. */
  get clip(): THREE.Plane | null {
    return this.section?.enabled ? this.section.plane : null;
  }

  setModel(model: Model | null): void {
    this.section?.dispose();
    this.measure?.dispose();
    this.landmarks?.dispose();
    this.section = this.measure = this.landmarks = null;
    this.active = null;
    this.hover = null;
    this.model = model;
    if (model) {
      this.section = new SectionTool(this.viewer, model);
      this.section.onStats = () => this.renderSectionStats();
      this.measure = new MeasureTool(this.viewer, model);
      this.measure.onChange = () => this.renderMeasure();
      this.landmarks = new LandmarkTool(this.viewer, model, () => this.clip);
      this.landmarks.onChange = () => this.renderLandmarks();
    }
    this.el.sectionPanel.hidden = true;
    this.host.updateBackTint();
    this.syncMode();
    this.renderMeasure();
    this.renderLandmarks();
  }

  // ---------------------------------------------------------------------------
  // modes
  // ---------------------------------------------------------------------------

  toggle(tool: ClickTool): void {
    if (!this.model) return;
    this.measure?.cancel();
    this.active = this.active === tool ? null : tool;
    this.hover = null;
    if (this.active && !this.model.bvhReady) this.host.toast('正在后台建立拾取加速，完成后就能在模型上取点（几秒钟）', 'info', 3500);
    this.syncMode();
    if (this.active === 'measure') this.renderMeasure();
    if (this.active === 'landmarks') this.renderLandmarks();
  }

  toggleSection(): void {
    const s = this.section;
    if (!s) return;
    s.setEnabled(!s.enabled);
    this.el.sectionPanel.hidden = !s.enabled;
    this.syncSectionPanel();
    this.host.updateBackTint();
    this.host.syncToolbar();
    // the landmark dimming depends on the cut
    this.viewer.requestRender();
  }

  /** Toolbar buttons and panel buttons of the tools; false when `action` is not theirs. */
  runAction(action: string): boolean {
    switch (action) {
      case 'measure':
        this.toggle('measure');
        return true;
      case 'landmarks':
        this.toggle('landmarks');
        return true;
      case 'section':
        this.toggleSection();
        return true;
      case 'measure-clear':
        this.measure?.clear();
        return true;
      case 'landmark-mirror': {
        if (!this.landmarks || !this.model) return true;
        if (!this.model.bvhReady) {
          this.host.toast('拾取加速还在建立，稍后再试', 'info', 2500);
          return true;
        }
        const n = this.landmarks.mirror(false);
        this.host.toast(n ? `已补出 ${n} 个对称点（按 X = 0 镜像，并吸附到表面）` : '没有需要补的点：点都在对称面上，或对面已经有点了', 'info', 3500);
        return true;
      }
      case 'landmark-import':
        this.el.landmarkFile.click();
        return true;
      case 'landmark-export-json':
        this.exportLandmarks('json');
        return true;
      case 'landmark-export-csv':
        this.exportLandmarks('csv');
        return true;
      case 'landmark-clear':
        this.clearLandmarks();
        return true;
    }
    return false;
  }

  private syncMode(): void {
    const a = this.active;
    this.el.viewport.classList.toggle('measuring', !!a);
    const hint = a === 'measure' ? HINTS[this.measure?.mode ?? 'distance'] : a ? HINTS[a] : '';
    this.el.hint.textContent = hint;
    this.el.hint.hidden = !hint;
    this.overlay.setColor(OVERLAY_COLOR[a === 'landmarks' ? 'landmarks' : (this.measure?.mode ?? 'distance')]);
    this.el.measureCard.hidden = !(a === 'measure' || (this.measure?.items.length ?? 0) > 0);
    this.el.landmarkCard.hidden = !(a === 'landmarks' || (this.landmarks?.items.length ?? 0) > 0);
    this.updateOverlay();
    this.host.syncToolbar();
  }

  // ---------------------------------------------------------------------------
  // pointer and keys (from the canvas)
  // ---------------------------------------------------------------------------

  private pickAt(x: number, y: number, snap: boolean): PickHit | null {
    if (!this.model) return null;
    const hit = pick(this.viewer, this.model, x, y, this.clip);
    return hit && snap ? snapToVertex(hit) : hit;
  }

  /** A click on the canvas; true when a tool took it. */
  handleClick(e: MouseEvent): boolean {
    const model = this.model;
    if (!this.active || !model) return false;
    const hit = this.pickAt(e.clientX, e.clientY, e.shiftKey);
    if (!hit) {
      if (!model.bvhReady) this.host.toast('拾取加速还在建立，完成后就能在模型上取点', 'info', 2500);
      return true;
    }
    if (this.active === 'measure') {
      const note = this.measure!.click(hit);
      if (note) this.host.toast(note, 'info', 4000);
    } else {
      this.landmarks!.add(hit);
    }
    this.hover = null;
    this.updateOverlay();
    return true;
  }

  handleMove(e: PointerEvent): void {
    if (!this.active || e.buttons) {
      if (this.hover) {
        this.hover = null;
        this.updateOverlay();
      }
      return;
    }
    this.pointer = { x: e.clientX, y: e.clientY, shift: e.shiftKey };
    if (!this.moveRaf) this.moveRaf = requestAnimationFrame(() => this.doHover());
  }

  handleLeave(): void {
    this.pointer = null;
    this.hover = null;
    this.updateOverlay();
  }

  private doHover(): void {
    this.moveRaf = 0;
    const p = this.pointer;
    this.hover = p && this.active ? this.pickAt(p.x, p.y, p.shift) : null;
    this.hoverSnapped = !!p?.shift;
    this.updateOverlay();
  }

  /** Esc: drop the half-made measurement, then leave the tool. True when it did something. */
  handleEscape(): boolean {
    if (this.measure?.cancel()) {
      this.updateOverlay();
      return true;
    }
    if (this.active) {
      this.toggle(this.active);
      return true;
    }
    return false;
  }

  /** Keys of the tools; true when handled. */
  handleKey(e: KeyboardEvent): boolean {
    switch (e.key.toLowerCase()) {
      case 'm':
        this.toggle('measure');
        return true;
      case 'l':
        this.toggle('landmarks');
        return true;
      case 'c':
        this.toggleSection();
        return true;
      case 'delete':
      case 'backspace': {
        const lm = this.landmarks;
        if (this.active !== 'landmarks' || !lm || lm.selectedId < 0) return false;
        lm.remove(lm.selectedId);
        return true;
      }
    }
    return false;
  }

  private updateOverlay(): void {
    const model = this.model;
    if (!this.active || !model) {
      this.overlay.clear();
      return;
    }
    const cursor = this.hover ? this.viewer.toScreen(this.hover.point) : null;
    if (cursor) this.overlay.showCursor(cursor.x, cursor.y, this.hoverSnapped);
    else this.overlay.hideCursor();
    const pending = this.active === 'measure' ? this.measure?.pending : null;
    const anchor = pending ? this.viewer.toScreen(pending.point) : null;
    if (anchor) this.overlay.showAnchor(anchor.x, anchor.y);
    if (anchor && cursor && this.hover) {
      const d = this.measure!.previewDistance(this.hover.point) ?? 0;
      this.overlay.showBand(anchor.x, anchor.y, cursor.x, cursor.y, formatLength(d * model.mm));
    } else this.overlay.hideBand();
    if (!anchor) this.overlay.clearAnchor();
  }

  // ---------------------------------------------------------------------------
  // model changes
  // ---------------------------------------------------------------------------

  /** Units, visibility or placement changed. */
  refresh(): void {
    this.section?.invalidate();
    this.syncSectionPanel();
    this.measure?.refresh();
    this.renderMeasure();
    this.renderLandmarks();
  }

  /** Picking became ready: cut lines can be computed now. */
  onBvhReady(): void {
    this.section?.invalidate();
  }

  // ---------------------------------------------------------------------------
  // section panel
  // ---------------------------------------------------------------------------

  private bindSection(): void {
    this.el.sectionAxis.addEventListener('click', (e) => {
      const b = (e.target as Element).closest<HTMLElement>('[data-axis]');
      if (!b || !this.section) return;
      this.section.setAxis(b.dataset.axis as Axis);
      this.syncSectionPanel();
    });
    this.el.sectionRange.addEventListener('input', () => {
      const s = this.section;
      if (!s) return;
      s.setValue(s.min + ((s.max - s.min) * Number(this.el.sectionRange.value)) / 1000, true);
      this.el.sectionValue.value = (s.value * this.mm).toFixed(2);
    });
    this.el.sectionValue.addEventListener('change', () => {
      const v = Number(this.el.sectionValue.value);
      if (this.section && Number.isFinite(v)) this.section.setValue(v / this.mm);
      this.syncSectionPanel();
    });
    this.el.sectionFlip.addEventListener('change', () => this.section?.setFlipped(this.el.sectionFlip.checked));
    this.el.sectionShowPlane.addEventListener('change', () => this.section?.setShowPlane(this.el.sectionShowPlane.checked));
  }

  private get mm(): number {
    return this.model?.mm ?? 1;
  }

  private syncSectionPanel(): void {
    const s = this.section;
    if (!s) return;
    this.el.sectionAxis.querySelectorAll<HTMLElement>('[data-axis]').forEach((b) => b.classList.toggle('active', b.dataset.axis === s.axis));
    this.el.sectionRange.value = String(Math.round(((s.value - s.min) / (s.max - s.min || 1)) * 1000));
    this.el.sectionValue.value = (s.value * this.mm).toFixed(2);
    this.el.sectionFlip.checked = s.flipped;
    this.el.sectionShowPlane.checked = s.showPlane;
    this.renderSectionStats();
  }

  private renderSectionStats(): void {
    const s = this.section;
    const box = this.el.sectionStats;
    if (!s?.enabled) {
      box.innerHTML = '';
      return;
    }
    const st = s.stats;
    const mm = this.mm;
    if (!st) {
      box.innerHTML = `<p class="muted">${s.waiting ? '拾取加速建立后显示截面轮廓…' : '这个位置没有切到模型。'}</p>`;
      return;
    }
    const approx = st.closed ? '' : '≈ ';
    box.innerHTML = `<dl>
      <dt>周长</dt><dd>${esc(formatLength(st.perimeter * mm))}</dd>
      <dt>截面积</dt><dd>${approx}${esc(formatArea(st.area * mm * mm))}</dd>
      <dt>尺寸</dt><dd>${AXIS_LABEL[st.extentAxes[0]]} ${esc(formatLength(st.extent[0] * mm))} × ${AXIS_LABEL[st.extentAxes[1]]} ${esc(formatLength(st.extent[1] * mm))}</dd>
      <dt>轮廓</dt><dd>${st.loops} 条${st.closed ? '，均闭合' : '，有开口（网格在此处有洞，面积为近似值）'}</dd>
    </dl>${s.waiting ? '<p class="muted">部分网格的拾取加速尚未就绪，未计入。</p>' : ''}`;
  }

  // ---------------------------------------------------------------------------
  // measure card
  // ---------------------------------------------------------------------------

  private bindMeasure(): void {
    this.el.measureMode.addEventListener('click', (e) => {
      const b = (e.target as Element).closest<HTMLElement>('[data-mode]');
      if (!b || !this.measure) return;
      this.measure.cancel();
      this.measure.setMode(b.dataset.mode as MeasureMode);
      if (this.active !== 'measure') this.toggle('measure');
      this.syncMode();
    });
    this.el.measureBox.addEventListener('change', () => this.measure?.setShowBox(this.el.measureBox.checked));
    this.el.measureList.addEventListener('click', (e) => {
      const del = (e.target as Element).closest<HTMLElement>('[data-measure-del]');
      if (del) this.measure?.remove(Number(del.dataset.measureDel));
    });
  }

  private renderMeasure(): void {
    const m = this.measure;
    const mm = this.mm;
    this.el.measureMode.querySelectorAll<HTMLElement>('[data-mode]').forEach((b) => b.classList.toggle('active', b.dataset.mode === (m?.mode ?? 'distance')));
    this.el.measureBox.checked = !!m?.showBox;
    if (!m) {
      this.el.measureList.innerHTML = '';
      return;
    }
    const len = (v: number) => esc(formatLength(v * mm));
    const rows = m.items.map((it, i) => {
      const v = m.values(it);
      const surface = it.kind === 'surface' && v.surface !== null;
      const head = surface ? `沿表面 <b>${len(v.surface!)}</b>` : `直线 <b>${len(v.straight)}</b>`;
      const sub = surface
        ? `直线距离 ${len(v.straight)}，多出 ${((v.surface! / v.straight - 1) * 100).toFixed(1)}%`
        : `ΔX ${Math.abs(v.delta.x * mm).toFixed(2)} · ΔY ${Math.abs(v.delta.y * mm).toFixed(2)} · ΔZ ${Math.abs(v.delta.z * mm).toFixed(2)} mm`;
      const note = it.note ? `<div class="sub warn">${esc(it.note)}</div>` : '';
      return `<div class="measure-item ${surface ? 'surface' : ''}"><div><span class="muted">#${i + 1}</span> ${head}</div><div class="sub">${sub}</div>${note}<button class="icon-btn del" data-measure-del="${it.id}" title="删除">✕</button></div>`;
    });
    const pending = m.pending && this.active === 'measure' ? '<p class="muted measure-pending">已选第一个点，再单击第二个点…</p>' : '';
    this.el.measureList.innerHTML = rows.join('') + pending || '<p class="muted">还没有测量。</p>';
    this.syncMode();
  }

  // ---------------------------------------------------------------------------
  // landmark card
  // ---------------------------------------------------------------------------

  private bindLandmarks(): void {
    const list = this.el.landmarkList;
    list.addEventListener('click', (e) => {
      const t = e.target as Element;
      const lm = this.landmarks;
      if (!lm) return;
      const del = t.closest<HTMLElement>('[data-lm-del]');
      if (del) return lm.remove(Number(del.dataset.lmDel));
      const focus = t.closest<HTMLElement>('[data-lm-focus]');
      if (focus) {
        const l = lm.byId(Number(focus.dataset.lmFocus));
        if (l) this.host.lookAt(lm.worldPoint(l));
        lm.select(Number(focus.dataset.lmFocus));
        return;
      }
      const row = t.closest<HTMLElement>('[data-lm]');
      if (row && !t.closest('input')) lm.select(Number(row.dataset.lm));
    });
    list.addEventListener('focusin', (e) => {
      const input = (e.target as Element).closest<HTMLInputElement>('[data-lm-name]');
      if (input && this.landmarks) this.landmarks.select(Number(input.dataset.lmName));
    });
    list.addEventListener('change', (e) => {
      const input = (e.target as Element).closest<HTMLInputElement>('[data-lm-name]');
      if (input) this.landmarks?.rename(Number(input.dataset.lmName), input.value);
    });
    list.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') (e.target as HTMLElement).blur();
    });
    this.el.landmarkFile.addEventListener('change', async () => {
      const file = this.el.landmarkFile.files?.[0];
      this.el.landmarkFile.value = '';
      if (!file || !this.landmarks) return;
      try {
        const n = this.landmarks.importJSON(await file.text());
        this.host.toast(n ? `已导入 ${n} 个标注点` : '文件里没有可用的点', 'info', 3000);
      } catch (err) {
        this.host.toast(err instanceof Error ? err.message : String(err), 'error');
      }
    });
  }

  private renderLandmarks(): void {
    const lm = this.landmarks;
    const list = this.el.landmarkList;
    if (!lm) {
      list.innerHTML = '';
      return;
    }
    // keep the name being edited
    const editing = list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.lmName : undefined;
    const mm = this.mm;
    const c = (v: number) => (v * mm).toFixed(2);
    list.innerHTML = lm.items.length
      ? lm.items
          .map(
            (l) => `<div class="lm-row${l.id === lm.selectedId ? ' selected' : ''}" data-lm="${l.id}">
              <input class="lm-name" data-lm-name="${l.id}" value="${esc(l.name)}" aria-label="名称" spellcheck="false" />
              <span class="lm-coord" title="X, Y, Z（毫米，文件坐标系）">${c(l.point.x)}, ${c(l.point.y)}, ${c(l.point.z)}</span>
              <button class="icon-btn" data-lm-focus="${l.id}" title="转到此点">◎</button>
              <button class="icon-btn" data-lm-del="${l.id}" title="删除">✕</button>
            </div>`,
          )
          .join('')
      : '<p class="muted">在模型上单击添加标注点。</p>';
    if (editing) list.querySelector<HTMLInputElement>(`[data-lm-name="${editing}"]`)?.focus();
    this.syncMode();
  }

  private exportLandmarks(kind: 'json' | 'csv'): void {
    const lm = this.landmarks;
    if (!lm || !this.model) return;
    if (!lm.items.length) {
      this.host.toast('还没有标注点', 'info', 2500);
      return;
    }
    const base = this.model.fileName.replace(/\.[^.]+$/, '') || 'model';
    if (kind === 'json') download(new Blob([lm.toJSON()], { type: 'application/json' }), `${base}-标注点.json`);
    else download(new Blob([lm.toCSV()], { type: 'text/csv' }), `${base}-标注点.csv`);
  }

  /** 清空 asks once more by changing its label for a few seconds. */
  private clearLandmarks(): void {
    const btn = this.el.landmarkClear;
    if (!this.landmarks?.items.length) return;
    if (!this.clearArmed) {
      btn.textContent = '确认清空？';
      btn.classList.add('armed');
      this.clearArmed = window.setTimeout(() => this.disarmClear(), 3000);
      return;
    }
    this.disarmClear();
    this.landmarks.clear();
  }

  private disarmClear(): void {
    window.clearTimeout(this.clearArmed);
    this.clearArmed = 0;
    this.el.landmarkClear.textContent = '清空';
    this.el.landmarkClear.classList.remove('armed');
  }
}
