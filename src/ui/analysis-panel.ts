import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { signedDistance, type Reference } from '../core/analysis/deviation';
import { despeckle, hasValue, heatStats, histogram, NO_VALUE, type HeatStats } from '../core/analysis/heat';
import { thicknessAt } from '../core/analysis/thickness';
import type { Hole, Piece, TopologyReport } from '../core/analysis/topology';
import { serializeBvh, type SerializedBvh } from '../core/bvh';
import { applyRepair, type RepairOptions } from '../core/edit/repair';
import { vertexNormals, type MeshData } from '../core/fbx/geometry';
import { formatArea, formatLength, formatVolume, MM_PER, UNIT_NAMES, type NamedUnit } from '../core/units';
import { CancelledError, ModelLoader } from '../loader';
import { runTask, type TaskHandle } from '../tasks';
import { CheckMarks, MARK_COLORS, type MarkKind } from '../viewer/check-marks';
import { COMPARE_ACCEPT, readCompareFile, type CompareSource } from '../viewer/compare';
import { DIVERGING, legendGradient, NO_VALUE_COLOR, SEQUENTIAL, setHeatScale, type HeatScale } from '../viewer/heatmap';
import type { GeometryEntry, HeatValues, MeshRecord, Model } from '../viewer/model';
import { pick, type PickHit } from '../viewer/picking';
import type { Viewer } from '../viewer/viewer';
import { $, esc, fmtInt, fmtSeconds } from './dom';

export interface AnalysisHost {
  toast(message: string, kind: 'error' | 'info', timeout?: number): void;
  /** the meshes were replaced (clean-up) */
  afterEdit(): void;
  syncToolbar(): void;
  /** the kept side of the section, while one is on */
  clip(): THREE.Plane | null;
  /** another panel works on the meshes (simplify, crop): analysis waits for it */
  otherBusy(): boolean;
  /** a heat map was shown or cleared (export can write its colours) */
  heatChanged(): void;
}

type Tab = 'check' | 'thickness' | 'compare';
type Mode = 'quick' | 'full';
type Job = 'check' | 'repair' | 'thickness' | 'compare';

/** measured on the sample (laptop CPU): µs per vertex for a thickness ray and for a closest-point search */
const US_PER_RAY = 10;
const US_PER_POINT = 4.5;
/** above this many vertices the work is split over two workers (each holds a copy of the mesh and its BVH) */
const SPLIT_ABOVE = 400_000;

/** Uniform scale of a transform made of rotations, mirrors and uniform scales (placement, node transforms). */
const scaleOf = (m: THREE.Matrix4) => Math.cbrt(Math.abs(m.determinant())) || 1;

const niceStep = (v: number) => {
  if (!(v > 0)) return 0.1;
  const e = Math.pow(10, Math.floor(Math.log10(v)));
  const m = v / e;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * e;
};

interface CheckResult {
  reports: { entry: GeometryEntry; geometry: THREE.BufferGeometry; report: TopologyReport }[];
  ms: number;
}

interface Found<T> {
  entry: GeometryEntry;
  rec: MeshRecord;
  item: T;
  /** world units per geometry unit */
  scale: number;
}

interface HeatResult {
  kind: 'thickness' | 'deviation';
  mode: Mode;
  /** the values are on the interaction proxies only (quick mode, and a mesh big enough to have one) */
  proxy: boolean;
  stats: HeatStats;
  /** every value (root-frame units), for the histogram */
  values: Float32Array;
  /** isolated spikes replaced by their neighbours' median (thickness) */
  despeckled: number;
  ms: number;
}

interface Comparison {
  source: CompareSource;
  unit: NamedUnit;
  /** the analysis frame: the model's root frame (file units, before the placement) shifted by −origin */
  origin: THREE.Vector3;
  mesh: THREE.Mesh;
  ref: Reference | null;
  serialized: SerializedBvh | null;
  /** points farther away than this get no value (analysis-frame units) */
  far: number;
}

/** 网格检查, 厚度, 版本对比: analysis of the shown meshes, results as marks and heat maps. */
export class AnalysisPanel {
  open = false;
  busy = false;
  private tab: Tab = 'check';
  private model: Model | null = null;
  private job: Job | null = null;
  /** bumped when the meshes or the model change: a job of an older epoch reports nothing */
  private epoch = 0;
  private jobEpoch = 0;
  private cancelled = false;
  private readonly handles = new Set<TaskHandle<unknown>>();
  private timer = 0;
  private check: CheckResult | null = null;
  private marksVisible = true;
  private heat: HeatResult | null = null;
  private scale: HeatScale | null = null;
  private comparison: Comparison | null = null;
  /** the model's unit changed while a job ran: place the comparison model again afterwards */
  private pendingPlace = false;
  private thicknessMode: Mode = 'quick';
  private compareMode: Mode = 'quick';
  private readonly marks = new CheckMarks();
  private readonly compareLoader = new ModelLoader();
  private tipFrame = 0;
  private readonly ghostMaterial = new THREE.MeshStandardMaterial({ color: 0x4f7df0, roughness: 0.6, transparent: true, opacity: 0.28, depthWrite: false, side: THREE.DoubleSide });

  private readonly el = {
    card: $('#analysis-card'),
    tabs: $('#analysis-tabs'),
    checkRun: $<HTMLButtonElement>('#check-run'),
    checkStatus: $('#check-status'),
    checkResult: $('#check-result'),
    repairBox: $('#repair-box'),
    repairDup: $<HTMLInputElement>('#repair-dup'),
    repairPieces: $<HTMLInputElement>('#repair-pieces'),
    repairMin: $<HTMLInputElement>('#repair-min'),
    repairHoles: $<HTMLInputElement>('#repair-holes'),
    repairHole: $<HTMLInputElement>('#repair-hole'),
    repairRun: $<HTMLButtonElement>('#repair-run'),
    repairStatus: $('#repair-status'),
    thicknessMode: $('#thickness-mode'),
    thicknessNote: $('#thickness-note'),
    thicknessRun: $<HTMLButtonElement>('#thickness-run'),
    thicknessStatus: $('#thickness-status'),
    thicknessResult: $('#thickness-result'),
    thicknessScale: $('#thickness-scale'),
    thicknessLo: $<HTMLInputElement>('#thickness-lo'),
    thicknessHi: $<HTMLInputElement>('#thickness-hi'),
    compareOpen: $<HTMLButtonElement>('#compare-open'),
    compareClose: $<HTMLButtonElement>('#compare-close'),
    compareFile: $<HTMLInputElement>('#compare-file'),
    compareInfo: $('#compare-info'),
    compareOptions: $('#compare-options'),
    compareUnit: $<HTMLSelectElement>('#compare-unit'),
    compareShow: $<HTMLInputElement>('#compare-show'),
    compareMode: $('#compare-mode'),
    compareNote: $('#compare-note'),
    compareRun: $<HTMLButtonElement>('#compare-run'),
    compareStatus: $('#compare-status'),
    compareResult: $('#compare-result'),
    compareScale: $('#compare-scale'),
    compareTol: $<HTMLInputElement>('#compare-tol'),
    compareRange: $<HTMLInputElement>('#compare-range'),
    heatClear: $('#heat-clear-row'),
    legend: $('#heat-legend'),
    tip: $('#heat-tip'),
  };

  constructor(
    private readonly viewer: Viewer,
    private readonly host: AnalysisHost,
  ) {
    const el = this.el;
    el.tabs.addEventListener('click', (e) => {
      const b = (e.target as Element).closest<HTMLElement>('[data-tab]');
      if (b) this.setTab(b.dataset.tab as Tab);
    });
    el.thicknessMode.addEventListener('click', (e) => {
      const b = (e.target as Element).closest<HTMLElement>('[data-mode]');
      if (b) {
        this.thicknessMode = b.dataset.mode as Mode;
        this.render();
      }
    });
    el.compareMode.addEventListener('click', (e) => {
      const b = (e.target as Element).closest<HTMLElement>('[data-mode]');
      if (b) {
        this.compareMode = b.dataset.mode as Mode;
        this.render();
      }
    });
    el.compareUnit.innerHTML = (Object.keys(MM_PER) as NamedUnit[]).map((u) => `<option value="${u}">${UNIT_NAMES[u]}（${u}）</option>`).join('');
    el.compareUnit.addEventListener('change', () => void this.setCompareUnit(el.compareUnit.value as NamedUnit));
    el.compareFile.accept = COMPARE_ACCEPT;
    el.compareFile.addEventListener('change', () => {
      const f = el.compareFile.files?.[0];
      el.compareFile.value = '';
      if (f) void this.openCompare(f);
    });
    el.compareShow.addEventListener('change', () => {
      if (this.comparison) this.comparison.mesh.visible = el.compareShow.checked;
      this.viewer.requestRender();
    });
    for (const input of [el.thicknessLo, el.thicknessHi, el.compareTol, el.compareRange]) input.addEventListener('input', () => this.readScale());
    el.checkResult.addEventListener('click', (e) => {
      const b = (e.target as Element).closest<HTMLElement>('[data-focus]');
      if (b) this.focusFound(b.dataset.focus!);
    });
    el.checkResult.addEventListener('change', (e) => {
      const t = e.target as HTMLInputElement;
      if (t.id === 'check-marks') {
        this.marksVisible = t.checked;
        this.marks.setVisible(t.checked);
        this.viewer.requestRender();
      }
    });
  }

  // ---------------------------------------------------------------------------
  // panel
  // ---------------------------------------------------------------------------

  setModel(model: Model | null): void {
    this.cancel();
    this.epoch++;
    this.dropResults();
    this.removeComparison();
    this.model = model;
    for (const s of [this.el.checkStatus, this.el.repairStatus, this.el.thicknessStatus, this.el.compareStatus]) s.innerHTML = '';
    this.render();
  }

  toggle(): void {
    this.open = !this.open;
    this.render();
    this.host.syncToolbar();
  }

  runAction(action: string): boolean {
    switch (action) {
      case 'analysis':
        this.toggle();
        return true;
      case 'check-run':
        void this.runCheck();
        return true;
      case 'repair-run':
        void this.runRepair();
        return true;
      case 'thickness-run':
        void this.runThickness();
        return true;
      case 'compare-open':
        this.el.compareFile.click();
        return true;
      case 'compare-close':
        this.removeComparison();
        this.el.compareStatus.innerHTML = '';
        this.render();
        return true;
      case 'compare-run':
        void this.runCompare();
        return true;
      case 'analysis-cancel':
        this.cancel();
        return true;
      case 'heat-clear':
        this.clearHeat();
        return true;
    }
    return false;
  }

  private setTab(tab: Tab): void {
    this.tab = tab;
    this.render();
  }

  /** The meshes changed (simplify, crop, undo, clean-up): results about the old ones are dropped. */
  invalidate(): void {
    this.cancel();
    this.epoch++;
    this.dropResults();
    for (const s of [this.el.checkStatus, this.el.thicknessStatus, this.el.compareStatus]) s.innerHTML = '';
    this.render();
  }

  /** The model's unit changed: the comparison model is scaled anew, numbers are shown in the new unit. */
  unitChanged(): void {
    const c = this.comparison;
    if (c) {
      if (this.heat?.kind === 'deviation') this.clearHeat();
      if (this.busy) {
        this.pendingPlace = true;
        this.cancel();
      } else void this.setCompareUnit(c.unit);
    }
    this.render();
  }

  /** The placement changed (scale, mirror): numbers are shown for the placed model. */
  placementChanged(): void {
    this.render();
  }

  private dropResults(): void {
    this.check = null;
    this.marks.clear();
    this.clearHeat();
  }

  private clearHeat(): void {
    this.heat = null;
    this.scale = null;
    this.model?.clearHeat();
    this.host.heatChanged();
    this.hideTip();
    this.render();
    this.viewer.requestRender();
  }

  /** Millimetres per unit of the heat values (root frame: file units, then the placement's scale). */
  private get k(): number {
    const model = this.model;
    return model ? model.mm * scaleOf(model.root.matrix) : 1;
  }

  render(): void {
    const el = this.el;
    const model = this.model;
    el.card.hidden = !this.open || !model;
    el.tabs.querySelectorAll<HTMLElement>('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === this.tab));
    el.card.querySelectorAll<HTMLElement>('[data-pane]').forEach((p) => (p.hidden = p.dataset.pane !== this.tab));
    el.card.querySelectorAll<HTMLElement>('[data-action="analysis-cancel"]').forEach((b) => (b.hidden = !this.busy));
    const idle = !!model && !this.busy && !this.host.otherBusy();
    el.checkRun.disabled = !idle;
    el.repairRun.disabled = !idle || !this.check;
    el.thicknessRun.disabled = !idle || !model.bvhReady;
    el.compareOpen.disabled = !idle;
    el.compareUnit.disabled = !idle;
    el.compareRun.disabled = !idle || !this.comparison?.ref;
    el.thicknessMode.querySelectorAll<HTMLElement>('[data-mode]').forEach((b) => b.classList.toggle('active', b.dataset.mode === this.thicknessMode));
    el.compareMode.querySelectorAll<HTMLElement>('[data-mode]').forEach((b) => b.classList.toggle('active', b.dataset.mode === this.compareMode));
    el.heatClear.hidden = !this.heat;
    if (model) {
      el.thicknessNote.textContent = this.modeNote(model, this.thicknessMode, US_PER_RAY) + (model.bvhReady ? '' : '（拾取加速建好后才能计算）');
      el.compareNote.textContent = this.modeNote(model, this.compareMode, US_PER_POINT);
    }
    this.renderCheck();
    this.renderHeat();
    this.renderComparison();
    this.renderLegend();
  }

  private modeNote(model: Model, mode: Mode, us: number): string {
    const entries = this.shownEntries(model);
    const all = entries.reduce((s, e) => s + e.data.position.length / 3, 0);
    if (mode === 'quick' && entries.some((e) => e.proxyVertices)) {
      const quick = entries.reduce((s, e) => s + (e.proxyVertices ? e.proxyVertices.length : e.data.position.length / 3), 0);
      return `只算交互代理用到的 ${fmtInt(quick)} 个顶点，几秒出结果，画在代理网格上；悬停读数仍是精确值。`;
    }
    const seconds = (all * us) / 1e6 / (all > SPLIT_ABOVE ? 2 : 1);
    return `算全部 ${fmtInt(all)} 个顶点${seconds > 3 ? `，约 ${Math.ceil(seconds / 5) * 5} 秒` : ''}。`;
  }

  // ---------------------------------------------------------------------------
  // jobs
  // ---------------------------------------------------------------------------

  private statusOf(job: Job): HTMLElement {
    return job === 'check' ? this.el.checkStatus : job === 'repair' ? this.el.repairStatus : job === 'thickness' ? this.el.thicknessStatus : this.el.compareStatus;
  }

  private begin(job: Job): void {
    this.busy = true;
    this.job = job;
    this.jobEpoch = this.epoch;
    this.cancelled = false;
    this.render();
    this.host.syncToolbar();
  }

  private end(): void {
    window.clearInterval(this.timer);
    this.timer = 0;
    if (this.job && this.jobEpoch === this.epoch) {
      if (this.cancelled) this.statusOf(this.job).innerHTML = '<span class="warn">已取消</span>';
    } else if (this.job) this.statusOf(this.job).innerHTML = '';
    this.busy = false;
    this.job = null;
    this.render();
    this.host.syncToolbar();
    if (this.pendingPlace && this.comparison) {
      this.pendingPlace = false;
      void this.setCompareUnit(this.comparison.unit);
    }
  }

  cancel(): void {
    if (!this.busy) return;
    this.cancelled = true;
    for (const h of this.handles) h.cancel();
    this.handles.clear();
    this.compareLoader.cancel();
  }

  private track<T>(handle: TaskHandle<T>): Promise<T> {
    this.handles.add(handle as TaskHandle<unknown>);
    return handle.promise.finally(() => this.handles.delete(handle as TaskHandle<unknown>));
  }

  /** The job's progress in its status line, refreshed every 200 ms. */
  private follow(job: Job, text: string, get: () => number | null): void {
    const start = performance.now();
    const show = () => {
      if (this.jobEpoch !== this.epoch) return;
      const p = get();
      this.statusOf(job).innerHTML = `<div>${esc(text)}${p === null ? '' : ` ${Math.round(p * 100)}%`} <span class="muted">已用 ${fmtSeconds(performance.now() - start)}</span></div>${
        p === null ? '' : `<div class="progress"><div class="progress-bar" style="width:${(Math.min(1, p) * 100).toFixed(1)}%"></div></div>`
      }`;
    };
    window.clearInterval(this.timer);
    show();
    this.timer = window.setInterval(show, 200);
  }

  private fail(job: Job, e: unknown): void {
    window.clearInterval(this.timer);
    if (e instanceof CancelledError || this.cancelled || this.jobEpoch !== this.epoch) return;
    console.error(e);
    this.statusOf(job).innerHTML = `<span class="warn">${esc(e instanceof Error ? e.message : String(e))}</span>`;
  }

  /** Geometries drawn by some shown node, with triangles. */
  private shownEntries(model: Model): GeometryEntry[] {
    const shown = new Set(model.recordsUnder(model.tree, true).map((r) => r.entry));
    return model.geometries.filter((e) => shown.has(e) && e.data.index.length);
  }

  private shownRecord(entry: GeometryEntry): MeshRecord {
    return entry.records.find((r) => this.model?.isShown(r.node)) ?? entry.records[0];
  }

  /** Root-frame units per geometry unit of a record (its nodes' scale). */
  private nodeScale(rec: MeshRecord): number {
    const model = this.model!;
    model.root.updateMatrixWorld(true);
    return scaleOf(rec.mesh.matrixWorld) / scaleOf(model.root.matrix);
  }

  /**
   * Splits `count` items over one or two workers (two from SPLIT_ABOVE on) and joins their values.
   * `report` gets the overall fraction done.
   */
  private async lanes(count: number, make: (from: number, to: number, onProgress: (p: number) => void) => TaskHandle<{ values: Float32Array }>, report: (p: number) => void): Promise<Float32Array> {
    const n = count > SPLIT_ABOVE && (navigator.hardwareConcurrency ?? 4) >= 4 ? 2 : 1;
    const parts = Array.from({ length: n }, (_, i) => [Math.floor((count * i) / n), Math.floor((count * (i + 1)) / n)]);
    const done = new Array<number>(n).fill(0);
    const out = new Float32Array(count);
    try {
      await Promise.all(
        parts.map(async ([from, to], i) => {
          const r = await this.track(
            make(from, to, (p) => {
              done[i] = p * (to - from);
              report(done.reduce((s, x) => s + x, 0) / Math.max(1, count));
            }),
          );
          out.set(r.values, from);
        }),
      );
    } catch (e) {
      for (const h of this.handles) h.cancel();
      throw e;
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // mesh check and clean-up
  // ---------------------------------------------------------------------------

  private async runCheck(): Promise<void> {
    const model = this.model;
    if (!model || this.busy || this.host.otherBusy()) return;
    const entries = this.shownEntries(model);
    if (!entries.length) return;
    this.marks.clear();
    this.check = null;
    this.begin('check');
    const epoch = this.epoch;
    const start = performance.now();
    let p = 0;
    this.follow('check', '正在检查网格…', () => p);
    try {
      const reports: CheckResult['reports'] = [];
      const total = entries.reduce((s, e) => s + e.data.stats.triangles, 0) || 1;
      let before = 0;
      for (const entry of entries) {
        const { data, geometry } = entry;
        const report = await this.track(
          runTask({ kind: 'topology', position: data.position, index: data.index, weld: data.weld }, { onProgress: (f) => (p = (before + f * data.stats.triangles) / total) }),
        );
        if (this.epoch !== epoch || entry.geometry !== geometry) throw new CancelledError();
        reports.push({ entry, geometry, report });
        before += data.stats.triangles;
      }
      this.check = { reports, ms: performance.now() - start };
      for (const { entry, report } of reports) {
        this.marks.add(entry, 'border', report.borderLines);
        this.marks.add(entry, 'nonManifold', report.nonManifoldLines);
        this.marks.add(entry, 'flipped', report.flippedLines);
      }
      this.marks.setVisible(this.marksVisible);
      this.el.checkStatus.innerHTML = '';
      this.viewer.requestRender();
    } catch (e) {
      this.fail('check', e);
    } finally {
      this.end();
    }
  }

  /** Totals over the checked geometries, for the shown uses of each (world units: placement included). */
  private checkTotals(c: CheckResult) {
    const model = this.model!;
    model.root.updateMatrixWorld(true);
    let volume = 0;
    let area = 0;
    const t = { triangles: 0, borderEdges: 0, nonManifoldEdges: 0, flippedEdges: 0, unbalancedEdges: 0, degenerate: 0, duplicates: 0, holeCount: 0, pieceCount: 0 };
    const holes: Found<Hole>[] = [];
    const pieces: Found<Piece>[] = [];
    for (const { entry, report: r } of c.reports) {
      for (const k of Object.keys(t) as (keyof typeof t)[]) t[k] += r[k];
      const uses = entry.records.filter((x) => model.isShown(x.node));
      for (const rec of uses.length ? uses : entry.records.slice(0, 1)) {
        // a mirror turns the triangles' winding around, the solid stays the same: the size counts, not the sign
        const det = Math.abs(rec.mesh.matrixWorld.determinant());
        volume += r.volume * det;
        area += r.area * Math.pow(det, 2 / 3);
      }
      const rec = this.shownRecord(entry);
      const scale = scaleOf(rec.mesh.matrixWorld);
      for (const item of r.holes) holes.push({ entry, rec, item, scale });
      for (const item of r.pieces) pieces.push({ entry, rec, item, scale });
    }
    holes.sort((a, b) => b.item.length * b.scale - a.item.length * a.scale);
    pieces.sort((a, b) => b.item.triangles - a.item.triangles);
    const closed = c.reports.every((x) => x.report.closed);
    const manifold = c.reports.every((x) => x.report.manifold);
    return { ...t, volume, area, holes, pieces, closed, manifold };
  }

  private renderCheck(): void {
    const c = this.check;
    const model = this.model;
    this.el.repairBox.hidden = !c;
    if (!c || !model) {
      this.el.checkResult.innerHTML = '';
      return;
    }
    const t = this.checkTotals(c);
    const mm = model.mm;
    const problems: string[] = [];
    if (t.holeCount) problems.push(`${fmtInt(t.holeCount)} 个破洞`);
    if (t.flippedEdges) problems.push('有朝向反了的面');
    if (t.unbalancedEdges > t.borderEdges + t.flippedEdges) problems.push('非流形边处不配对');
    let verdict: string;
    if (t.closed && t.manifold) verdict = '<div class="verdict ok">✔ 封闭（水密）</div>';
    else if (t.closed)
      verdict = `<div class="verdict warn">✔ 封闭，体积可信</div><div class="muted small-note">有 ${fmtInt(t.nonManifoldEdges)} 条非流形边：几片曲面沿同一条边相接。不影响体积，个别 3D 打印切片软件会报警告。</div>`;
    else verdict = `<div class="verdict bad">✘ 未封闭${problems.length ? `：${problems.join('，')}` : ''}</div>`;
    const volume = t.closed
      ? `${esc(formatVolume(Math.abs(t.volume) * mm ** 3))}${t.volume < 0 ? ' <span class="muted">（法线整体朝里）</span>' : ''}`
      : '<span class="muted">—（未封闭，算不准）</span>';
    const swatch = (k: MarkKind) => `<i class="swatch" style="background:${MARK_COLORS[k]}"></i>`;
    const row = (label: string, value: string, kind?: MarkKind) => `<dt>${kind ? swatch(kind) : ''}${label}</dt><dd>${value}</dd>`;
    const holeList = t.holes
      .slice(0, 5)
      .map((h, i) => `<li><span>周长 ${esc(formatLength(h.item.length * h.scale * mm))} · ${fmtInt(h.item.edges)} 条边</span><button class="btn small" data-focus="hole:${i}">查看</button></li>`)
      .join('');
    const pieceList =
      t.pieceCount > 1
        ? t.pieces
            .slice(0, 5)
            .map((p, i) => {
              const closed = !p.item.borderEdges ? ` · ${esc(formatVolume(Math.abs(p.item.volume) * (p.scale * mm) ** 3))}` : ' · 开放';
              return `<li><span>${fmtInt(p.item.triangles)} 面${closed}</span><button class="btn small" data-focus="piece:${i}">查看</button></li>`;
            })
            .join('')
        : '';
    const anyMarks = t.borderEdges + t.nonManifoldEdges + t.flippedEdges > 0;
    this.el.checkResult.innerHTML = `
      ${verdict}
      <dl>
        ${row('体积', volume)}
        ${row('表面积', esc(formatArea(t.area * mm * mm)))}
        ${row('破洞', t.holeCount ? `${fmtInt(t.holeCount)} 个（${fmtInt(t.borderEdges)} 条边界边）` : '无', 'border')}
        ${row('非流形边', t.nonManifoldEdges ? `${fmtInt(t.nonManifoldEdges)} 条` : '无', 'nonManifold')}
        ${row('朝向反了', t.flippedEdges ? `${fmtInt(t.flippedEdges)} 条边两侧朝向相反` : '无', 'flipped')}
        ${row('重复面', t.duplicates ? `${fmtInt(t.duplicates)} 个` : '无')}
        ${row('退化面', t.degenerate ? `${fmtInt(t.degenerate)} 个 <span class="muted">（面积为零）</span>` : '无')}
        ${row('连通块', `${fmtInt(t.pieceCount)} 个`)}
      </dl>
      ${holeList ? `<div class="muted small-note">最大的破洞</div><ul class="found-list">${holeList}</ul>` : ''}
      ${pieceList ? `<div class="muted small-note">最大的连通块</div><ul class="found-list">${pieceList}</ul>` : ''}
      ${anyMarks ? `<label class="check"><input type="checkbox" id="check-marks"${this.marksVisible ? ' checked' : ''} /> 在模型上标出问题边</label>` : ''}
      <div class="muted small-note">检查用时 ${fmtSeconds(c.ms)}</div>`;
  }

  /** Frames a hole or a piece from the lists. */
  private focusFound(key: string): void {
    const c = this.check;
    const model = this.model;
    if (!c || !model) return;
    const t = this.checkTotals(c);
    const [kind, i] = key.split(':');
    const found: Found<Hole | Piece> | undefined = kind === 'hole' ? t.holes[Number(i)] : t.pieces[Number(i)];
    if (!found) return;
    const box = new THREE.Box3(new THREE.Vector3(...found.item.min), new THREE.Vector3(...found.item.max)).applyMatrix4(found.rec.mesh.matrixWorld);
    // small finds: frame a little of the surface around them
    const all = model.boxOf(model.tree, true);
    const least = all.getSize(new THREE.Vector3()).length() * 0.06;
    const size = box.getSize(new THREE.Vector3()).length();
    if (size < least) box.expandByScalar((least - size) / 2);
    this.viewer.fit(box);
  }

  private async runRepair(): Promise<void> {
    const model = this.model;
    const check = this.check;
    if (!model || !check || this.busy || this.host.otherBusy()) return;
    const el = this.el;
    const options: RepairOptions = {
      duplicates: el.repairDup.checked,
      minPieceTriangles: el.repairPieces.checked ? Math.max(1, Math.round(Number(el.repairMin.value) || 0)) : 0,
      maxHoleEdges: el.repairHoles.checked ? Math.max(3, Math.round(Number(el.repairHole.value) || 0)) : 0,
    };
    if (!options.duplicates && !options.minPieceTriangles && !options.maxHoleEdges) {
      this.host.toast('请至少勾选一项清理内容', 'info', 2500);
      return;
    }
    const entries = check.reports.filter((r) => r.entry.geometry === r.geometry).map((r) => r.entry);
    this.begin('repair');
    const epoch = this.epoch;
    this.follow('repair', '正在清理…', () => null);
    const start = performance.now();
    const changes = new Map<GeometryEntry, MeshData>();
    const sum = { duplicates: 0, degenerate: 0, pieces: 0, pieceTriangles: 0, holes: 0, holesLeft: 0 };
    let ok = false;
    try {
      for (const entry of entries) {
        const { data, geometry } = entry;
        const plan = await this.track(runTask({ kind: 'repair', position: data.position, index: data.index, weld: data.weld, options }));
        if (this.epoch !== epoch || entry.geometry !== geometry) throw new CancelledError();
        if (!plan) continue;
        const r = applyRepair(data, plan);
        if (r.data !== data) changes.set(entry, r.data);
        for (const k of Object.keys(sum) as (keyof typeof sum)[]) sum[k] += r[k];
      }
      ok = true;
    } catch (e) {
      this.fail('repair', e);
    } finally {
      this.end();
    }
    if (!ok || this.epoch !== epoch) return;
    if (!changes.size) {
      el.repairStatus.innerHTML = `<span class="ok">没有需要清理的地方${sum.holesLeft ? `（${fmtInt(sum.holesLeft)} 个洞太大或不成环，没有补）` : ''}。</span>`;
      return;
    }
    model.applyEdit('清理网格', changes);
    this.host.afterEdit();
    const done: string[] = [];
    if (sum.duplicates + sum.degenerate) done.push(`去掉 ${fmtInt(sum.duplicates + sum.degenerate)} 个重复面`);
    if (sum.pieces) done.push(`去掉 ${fmtInt(sum.pieces)} 个小碎块（${fmtInt(sum.pieceTriangles)} 面）`);
    if (sum.holes) done.push(`补上 ${fmtInt(sum.holes)} 个洞`);
    const left = sum.holesLeft ? `；${fmtInt(sum.holesLeft)} 个洞太大或不成环，没有补` : '';
    el.repairStatus.innerHTML = `<span class="ok">已清理：${done.join('，')}${left}。用时 ${fmtSeconds(performance.now() - start)}，可在「处理」里撤销。</span>`;
    // show the state after the clean-up
    void this.runCheck();
  }

  // ---------------------------------------------------------------------------
  // thickness
  // ---------------------------------------------------------------------------

  private async runThickness(): Promise<void> {
    const model = this.model;
    if (!model || this.busy || this.host.otherBusy()) return;
    if (!model.bvhReady) {
      this.host.toast('拾取加速还在建立，稍后再试', 'info', 2500);
      return;
    }
    const entries = this.shownEntries(model);
    if (!entries.length) return;
    const mode = this.thicknessMode;
    this.begin('thickness');
    const epoch = this.epoch;
    const start = performance.now();
    let p = 0;
    this.follow('thickness', '正在计算厚度…', () => p);
    try {
      const values = new Map<GeometryEntry, HeatValues>();
      const all: Float32Array[] = [];
      const counts = entries.map((e) => (mode === 'quick' && e.proxyVertices ? e.proxyVertices.length : e.data.position.length / 3));
      const total = counts.reduce((s, n) => s + n, 0) || 1;
      let before = 0;
      let despeckled = 0;
      for (const [i, entry] of entries.entries()) {
        const { data, geometry } = entry;
        const quick = mode === 'quick' && !!entry.proxyVertices && !!entry.proxy?.index;
        const vertices = quick ? entry.proxyVertices : null;
        const normal = data.normal ?? vertexNormals(data.position, data.index);
        const bvh = serializeBvh(geometry.boundsTree as MeshBVH);
        const { near, far } = this.rayLimits(data);
        const count = counts[i];
        const measured = await this.lanes(
          count,
          (from, to, onProgress) => runTask({ kind: 'thickness', position: data.position, normal, index: data.index, bvh, vertices, from, to, near, far }, { onProgress }),
          (f) => (p = (before + f * count) / total),
        );
        if (this.epoch !== epoch || entry.geometry !== geometry) throw new CancelledError();
        // isolated spikes (a ray slipping out through a pore, a stray sheet inside) give way to their neighbours
        const ds = quick
          ? despeckle(measured, entry.proxy!.index!.array as Uint32Array)
          : await this.track(runTask({ kind: 'despeckle', values: measured, index: data.index }, { transfer: [measured.buffer] }));
        if (this.epoch !== epoch || entry.geometry !== geometry) throw new CancelledError();
        const out = ds.values;
        despeckled += ds.changed;
        // into root-frame units, like the deviation
        const s = this.nodeScale(this.shownRecord(entry));
        if (Math.abs(s - 1) > 1e-9) for (let j = 0; j < out.length; j++) if (hasValue(out[j])) out[j] *= s;
        values.set(entry, quick ? { full: null, proxy: out } : { full: out, proxy: null });
        all.push(out);
        before += count;
      }
      const joined = join(all);
      const stats = heatStats(joined);
      if (!stats.count) throw new Error('一处厚度也没量到：网格可能是开放的单层面，或者法线朝里（可以打开「背面」高亮看看）。');
      this.heat = { kind: 'thickness', mode, proxy: onProxies(entries, mode), stats, values: joined, despeckled, ms: performance.now() - start };
      // from 0 to twice the usual thickness: the usual is in the middle, thin spots red, thick ones blue
      const step = niceStep((2 * stats.p50) / 10);
      this.scale = { kind: 'thickness', lo: 0, hi: Math.max(step, Math.ceil((2 * stats.p50) / step) * step) };
      this.writeScaleInputs();
      setHeatScale(this.scale);
      model.setHeat(values, this.heat.proxy, 'thickness');
      this.host.heatChanged();
      this.el.thicknessStatus.innerHTML = '';
      this.viewer.requestRender();
    } catch (e) {
      this.fail('thickness', e);
    } finally {
      this.end();
    }
  }

  /** Rays start a hair off the surface and give up at half the mesh's size (geometry units). */
  private rayLimits(data: MeshData): { near: number; far: number } {
    const diag = Math.hypot(data.max[0] - data.min[0], data.max[1] - data.min[1], data.max[2] - data.min[2]);
    return { near: diag * 2e-5, far: diag * 0.5 };
  }

  // ---------------------------------------------------------------------------
  // deviation from another version
  // ---------------------------------------------------------------------------

  /** Matrix from a record's geometry to the model's root frame (file units, before the placement). */
  private toRoot(rec: MeshRecord): THREE.Matrix4 {
    const model = this.model!;
    return model.root.matrixWorld.clone().invert().multiply(rec.mesh.matrixWorld);
  }

  /** Bounds of the shown meshes in the root frame. */
  private rootBox(model: Model): THREE.Box3 {
    model.root.updateMatrixWorld(true);
    const box = new THREE.Box3();
    const b = new THREE.Box3();
    for (const rec of model.recordsUnder(model.tree, true)) box.union(b.copy(rec.entry.geometry.boundingBox!).applyMatrix4(this.toRoot(rec)));
    return box;
  }

  private async openCompare(file: File): Promise<void> {
    const model = this.model;
    if (!model || this.busy || this.host.otherBusy()) return;
    this.begin('compare');
    const epoch = this.epoch;
    this.follow('compare', `正在读取 ${file.name}…`, () => null);
    try {
      const source = await readCompareFile(file, this.compareLoader);
      if (this.epoch !== epoch) throw new CancelledError();
      this.removeComparison();
      const mesh = new THREE.Mesh(new THREE.BufferGeometry(), this.ghostMaterial);
      mesh.visible = this.el.compareShow.checked;
      mesh.raycast = () => {};
      mesh.renderOrder = 3;
      const box = this.rootBox(model);
      const origin = box.isEmpty() ? new THREE.Vector3() : box.getCenter(new THREE.Vector3());
      this.comparison = { source, unit: source.unit, origin, mesh, ref: null, serialized: null, far: 0 };
      model.root.add(mesh);
      this.el.compareUnit.value = source.unit;
      await this.placeComparison(epoch);
      this.el.compareStatus.innerHTML = '';
    } catch (e) {
      this.fail('compare', e);
    } finally {
      this.end();
    }
  }

  /** (Re)builds the comparison mesh in the analysis frame for its unit, and its BVH. */
  private async placeComparison(epoch: number): Promise<void> {
    const model = this.model!;
    const c = this.comparison!;
    const src = c.source;
    const k = MM_PER[c.unit] / model.mm;
    const offset = src.center.clone().multiplyScalar(k).sub(c.origin);
    const position = new Float32Array(src.position.length);
    for (let i = 0; i < position.length; i += 3) {
      position[i] = src.position[i] * k + offset.x;
      position[i + 1] = src.position[i + 1] * k + offset.y;
      position[i + 2] = src.position[i + 2] * k + offset.z;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(position, 3));
    if (src.normal) g.setAttribute('normal', new THREE.BufferAttribute(src.normal, 3));
    g.setIndex(new THREE.BufferAttribute(src.index, 1));
    if (!src.normal) g.computeVertexNormals();
    g.computeBoundingBox();
    g.computeBoundingSphere();
    c.mesh.geometry.dispose();
    c.mesh.geometry = g;
    c.mesh.position.copy(c.origin);
    c.mesh.updateMatrix();
    c.ref = null;
    c.serialized = null;
    // a quarter of the model's size: farther points have no counterpart
    c.far = this.rootBox(model).getSize(new THREE.Vector3()).length() * 0.25;
    this.render();
    this.viewer.requestRender();
    this.follow('compare', `正在为对比模型建立加速结构（${fmtInt(src.triangles)} 面）…`, () => null);
    const bvh = await this.track(runTask({ kind: 'bvh', position, index: src.index }));
    if (this.epoch !== epoch || this.comparison !== c || c.mesh.geometry !== g) throw new CancelledError();
    const tree = MeshBVH.deserialize({ version: 1, roots: bvh.roots, index: null, indirectBuffer: bvh.indirect } as never, g, { setIndex: false });
    g.boundsTree = tree;
    c.ref = { bvh: tree, position, index: src.index, normal: src.normal };
    c.serialized = bvh;
  }

  private async setCompareUnit(unit: NamedUnit): Promise<void> {
    const c = this.comparison;
    if (!c) return;
    if (this.busy) {
      this.el.compareUnit.value = c.unit;
      return;
    }
    c.unit = unit;
    if (this.heat?.kind === 'deviation') this.clearHeat();
    this.begin('compare');
    try {
      await this.placeComparison(this.epoch);
      this.el.compareStatus.innerHTML = '';
    } catch (e) {
      this.fail('compare', e);
    } finally {
      this.end();
    }
  }

  private removeComparison(): void {
    const c = this.comparison;
    if (!c) return;
    if (this.heat?.kind === 'deviation') this.clearHeat();
    c.mesh.removeFromParent();
    c.mesh.geometry.dispose();
    this.comparison = null;
    this.viewer.requestRender();
  }

  private async runCompare(): Promise<void> {
    const model = this.model;
    const c = this.comparison;
    if (!model || !c?.ref || !c.serialized || this.busy || this.host.otherBusy()) return;
    const entries = this.shownEntries(model);
    if (!entries.length) return;
    const mode = this.compareMode;
    this.begin('compare');
    const epoch = this.epoch;
    const start = performance.now();
    let p = 0;
    this.follow('compare', '正在计算偏差…', () => p);
    try {
      model.root.updateMatrixWorld(true);
      const values = new Map<GeometryEntry, HeatValues>();
      const all: Float32Array[] = [];
      const counts = entries.map((e) => (mode === 'quick' && e.proxyVertices ? e.proxyVertices.length : e.data.position.length / 3));
      const total = counts.reduce((s, n) => s + n, 0) || 1;
      let before = 0;
      const ref = c.ref;
      const bvh = c.serialized;
      for (const [i, entry] of entries.entries()) {
        const { data, geometry } = entry;
        const quick = mode === 'quick' && !!entry.proxyVertices;
        // the vertices in the analysis frame
        const m = this.toRoot(this.shownRecord(entry)).premultiply(new THREE.Matrix4().makeTranslation(-c.origin.x, -c.origin.y, -c.origin.z));
        const count = counts[i];
        const v = new THREE.Vector3();
        const P = data.position;
        const pv = entry.proxyVertices;
        const out = await this.lanes(
          count,
          (from, to, onProgress) => {
            const points = new Float32Array((to - from) * 3);
            for (let j = from; j < to; j++) {
              const s = (quick ? pv![j] : j) * 3;
              v.set(P[s], P[s + 1], P[s + 2]).applyMatrix4(m);
              points[(j - from) * 3] = v.x;
              points[(j - from) * 3 + 1] = v.y;
              points[(j - from) * 3 + 2] = v.z;
            }
            return runTask({ kind: 'deviation', points, position: ref.position, index: ref.index, normal: ref.normal, bvh, far: c.far }, { transfer: [points.buffer], onProgress });
          },
          (f) => (p = (before + f * count) / total),
        );
        if (this.epoch !== epoch || entry.geometry !== geometry || this.comparison !== c) throw new CancelledError();
        values.set(entry, quick ? { full: null, proxy: out } : { full: out, proxy: null });
        all.push(out);
        before += count;
      }
      const joined = join(all);
      const stats = heatStats(joined);
      if (!stats.count) throw new Error('没有一个顶点在对比模型附近：两个模型可能不在同一个坐标系里，或者单位不对。');
      this.heat = { kind: 'deviation', mode, proxy: onProxies(entries, mode), stats, values: joined, despeckled: 0, ms: performance.now() - start };
      const tol = Math.max(0, Number(this.el.compareTol.value) || 0) / this.k;
      const spread = Math.max(Math.abs(stats.p02), Math.abs(stats.p98));
      this.scale = { kind: 'deviation', tol, range: Math.max(niceStep(spread * 1.2), tol * 2, 1e-9) };
      this.writeScaleInputs();
      setHeatScale(this.scale);
      model.setHeat(values, this.heat.proxy, 'deviation');
      this.host.heatChanged();
      this.el.compareStatus.innerHTML = '';
      this.viewer.requestRender();
    } catch (e) {
      this.fail('compare', e);
    } finally {
      this.end();
    }
  }

  private renderComparison(): void {
    const c = this.comparison;
    const model = this.model;
    this.el.compareClose.hidden = !c;
    this.el.compareOptions.hidden = !c;
    if (!c || !model) {
      this.el.compareInfo.innerHTML = '';
      return;
    }
    const s = c.source;
    const unitNote = {
      fbx: '按 FBX 文件的单位设置',
      zbrush: 'ZBrush 导出，按毫米',
      saved: '按上次为这个文件选的单位',
      note: '文件里注明',
      gltf: 'glTF 规定为米',
      guess: '文件没有注明，按毫米',
    }[s.unitSource];
    let warn = '';
    const theirs = c.mesh.geometry.boundingBox;
    if (theirs) {
      // both in the analysis frame: of a different size → the unit is off; far apart → not the same frame
      const mine = this.rootBox(model).translate(c.origin.clone().negate());
      const d1 = mine.getSize(new THREE.Vector3()).length();
      const d2 = theirs.getSize(new THREE.Vector3()).length();
      const apart = mine.getCenter(new THREE.Vector3()).distanceTo(theirs.getCenter(new THREE.Vector3()));
      if (d1 > 0 && d2 > 0 && (d2 / d1 > 1.5 || d1 / d2 > 1.5)) warn = `两个模型大小相差 ${(Math.max(d1, d2) / Math.min(d1, d2)).toFixed(1)} 倍，对比模型的单位可能不对。`;
      else if (d1 > 0 && apart > d1 * 0.1) warn = `两个模型的位置相差 ${esc(formatLength(apart * this.k))}，可能不在同一个坐标系里。`;
    }
    this.el.compareInfo.innerHTML = `
      <dl>
        <dt>对比</dt><dd>${esc(s.name)}</dd>
        <dt>内容</dt><dd>${s.format} · ${fmtInt(s.triangles)} 面</dd>
        <dt>单位</dt><dd class="muted">${unitNote}</dd>
      </dl>
      ${warn ? `<div class="notice">${warn}</div>` : ''}`;
  }

  // ---------------------------------------------------------------------------
  // heat-map results, scale and legend
  // ---------------------------------------------------------------------------

  private writeScaleInputs(): void {
    const s = this.scale;
    const k = this.k;
    const f = (v: number) => String(Number((v * k).toPrecision(4)));
    if (s?.kind === 'thickness') {
      this.el.thicknessLo.value = f(s.lo);
      this.el.thicknessHi.value = f(s.hi);
    } else if (s?.kind === 'deviation') {
      this.el.compareTol.value = f(s.tol);
      this.el.compareRange.value = f(s.range);
    }
  }

  /** The scale inputs (mm) changed. */
  private readScale(): void {
    const s = this.scale;
    if (!s) return;
    const k = this.k;
    const num = (el: HTMLInputElement) => Number(el.value) / k;
    if (s.kind === 'thickness') {
      const lo = num(this.el.thicknessLo);
      const hi = num(this.el.thicknessHi);
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return;
      this.scale = { kind: 'thickness', lo, hi };
    } else {
      const tol = Math.max(0, num(this.el.compareTol));
      const range = num(this.el.compareRange);
      if (!Number.isFinite(tol) || !(range > 0)) return;
      this.scale = { kind: 'deviation', tol, range };
    }
    setHeatScale(this.scale);
    this.renderHeat();
    this.renderLegend();
    this.viewer.requestRender();
  }

  private renderHeat(): void {
    const h = this.model ? this.heat : null;
    const thickness = h?.kind === 'thickness' ? h : null;
    const deviation = h?.kind === 'deviation' ? h : null;
    this.el.thicknessScale.hidden = !thickness;
    this.el.compareScale.hidden = !deviation;
    this.el.thicknessResult.innerHTML = thickness ? this.heatSummary(thickness) : '';
    this.el.compareResult.innerHTML = deviation ? this.heatSummary(deviation) : '';
  }

  private heatSummary(h: HeatResult): string {
    const k = this.k;
    const s = h.stats;
    const len = (v: number) => esc(formatLength(v * k, 3));
    const signed = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${esc(formatLength(Math.abs(v) * k, 3))}`;
    const total = s.count + s.missing;
    const missing = s.missing ? `${fmtInt(s.missing)} 个（${((100 * s.missing) / Math.max(1, total)).toFixed(1)}%）` : '无';
    const scope = h.proxy ? '快速（代理顶点）' : h.mode === 'full' ? '精确（全部顶点）' : '全部顶点';
    let rows: string;
    if (h.kind === 'thickness') {
      rows = `<dt>薄处</dt><dd>2% 的顶点薄于 ${len(s.p02)}</dd><dt>中位</dt><dd>${len(s.p50)}</dd><dt>厚处</dt><dd>2% 的顶点厚于 ${len(s.p98)}</dd><dt>极值</dt><dd class="muted">${len(s.min)} – ${len(s.max)}</dd><dt>无值</dt><dd>${missing}</dd>`;
    } else {
      const scale = this.scale?.kind === 'deviation' ? this.scale : null;
      let inside = 0;
      if (scale) for (let i = 0; i < h.values.length; i++) if (hasValue(h.values[i]) && Math.abs(h.values[i]) <= scale.tol) inside++;
      rows = `<dt>最大偏外</dt><dd>${signed(Math.max(0, s.max))}</dd><dt>最大偏内</dt><dd>${signed(Math.min(0, s.min))}</dd><dt>平均</dt><dd>${len(s.meanAbs)} <span class="muted">（绝对值）</span></dd><dt>均方根</dt><dd>${len(s.rms)}</dd>${
        scale ? `<dt>公差内</dt><dd>${share(inside, s.count)} <span class="muted">（±${esc(formatLength(scale.tol * k, 3))}${inside < s.count ? `，${fmtInt(s.count - inside)} 个顶点超出` : ''}）</span></dd>` : ''
      }<dt>无值</dt><dd>${missing}</dd>`;
    }
    const cleaned = h.despeckled ? ` · 已滤除 ${fmtInt(h.despeckled)} 个孤立异常点` : '';
    return `<dl>${rows}</dl>${this.histogramHtml(h)}<div class="muted small-note">${scope} · ${fmtInt(total)} 个顶点${cleaned} · 用时 ${fmtSeconds(h.ms)}</div>`;
  }

  private histogramHtml(h: HeatResult): string {
    const s = this.scale;
    if (!s) return '';
    const bins = 32;
    const lo = s.kind === 'thickness' ? s.lo : -s.range;
    const hi = s.kind === 'thickness' ? s.hi : s.range;
    const counts = histogram(h.values, lo, hi, bins);
    const max = Math.max(1, ...counts);
    const colour = (t: number) => {
      if (s.kind === 'thickness') return SEQUENTIAL[Math.min(SEQUENTIAL.length - 1, Math.floor(t * SEQUENTIAL.length))];
      const v = lo + t * (hi - lo);
      if (Math.abs(v) <= s.tol) return DIVERGING.inside;
      const far = Math.abs(v) > (s.tol + s.range) / 2;
      return v > 0 ? DIVERGING.above[far ? 1 : 0] : DIVERGING.below[far ? 0 : 1];
    };
    const bars = Array.from(counts, (n, i) => `<div style="height:${n ? Math.max(4, (100 * n) / max).toFixed(1) : 0}%;background:${colour((i + 0.5) / bins)}" title="${fmtInt(n)}"></div>`).join('');
    const k = this.k;
    const f = (v: number) => esc(formatLength(v * k, 2));
    return `<div class="histogram" aria-hidden="true">${bars}</div><div class="histogram-axis"><span>${f(lo)}</span><span>${f(hi)}</span></div>`;
  }

  private renderLegend(): void {
    const s = this.scale;
    const legend = this.el.legend;
    if (!s || !this.heat || !this.model) {
      legend.hidden = true;
      return;
    }
    const k = this.k;
    const n = (v: number) => {
      const x = Number((v * k).toPrecision(3));
      return `${x > 0 && s.kind === 'deviation' ? '+' : ''}${x}`;
    };
    let ticks: [number, string][];
    let title: string;
    let note: string;
    if (s.kind === 'thickness') {
      title = '厚度（mm）';
      ticks = [
        [0, n(s.lo)],
        [50, n((s.lo + s.hi) / 2)],
        [100, n(s.hi)],
      ];
      note = `<i style="background:${NO_VALUE_COLOR}"></i>没找到对面`;
    } else {
      title = '偏差（mm）';
      const t = (Math.min(s.tol, s.range) / s.range) * 50;
      ticks = [
        [0, n(-s.range)],
        [50, '0'],
        [100, n(s.range)],
      ];
      if (t > 8 && t < 42) ticks.splice(1, 1, [50 - t, n(-s.tol)], [50 + t, n(s.tol)]);
      note = `<i style="background:${DIVERGING.inside}"></i>公差 ±${n(s.tol).replace('+', '')} 以内　<i style="background:${NO_VALUE_COLOR}"></i>太远，没有对应`;
    }
    legend.innerHTML = `<div class="title">${title}</div><div class="bar" style="background:${legendGradient(s)}"></div><div class="ticks">${ticks
      .map(([at, label]) => `<span style="left:${at}%">${label}</span>`)
      .join('')}</div><div class="note">${note}</div>`;
    legend.hidden = false;
  }

  // ---------------------------------------------------------------------------
  // hover read-out
  // ---------------------------------------------------------------------------

  handleMove(e: PointerEvent): void {
    if (!this.heat || !this.model || e.buttons) {
      this.handleLeave();
      return;
    }
    const { clientX, clientY } = e;
    cancelAnimationFrame(this.tipFrame);
    this.tipFrame = requestAnimationFrame(() => this.showTip(clientX, clientY));
  }

  handleLeave(): void {
    cancelAnimationFrame(this.tipFrame);
    this.hideTip();
  }

  private hideTip(): void {
    this.el.tip.hidden = true;
  }

  private showTip(x: number, y: number): void {
    const model = this.model;
    const h = this.heat;
    if (!model || !h) return this.hideTip();
    const hit = pick(this.viewer, model, x, y, this.host.clip());
    if (!hit || hit.cap) return this.hideTip();
    const v = h.kind === 'thickness' ? (this.shownAt(hit) ?? this.thicknessAtHit(hit)) : this.deviationAtHit(hit);
    const k = this.k;
    let text: string;
    if (!hasValue(v)) text = h.kind === 'thickness' ? '厚度：没找到对面' : '偏差：太远，没有对应';
    else if (h.kind === 'thickness') text = `厚度 ${formatLength(v * k, 2)}`;
    else text = `偏差 ${v > 0 ? '+' : v < 0 ? '−' : ''}${formatLength(Math.abs(v) * k, 3)}${this.scale?.kind === 'deviation' && Math.abs(v) <= this.scale.tol ? '（公差内）' : ''}`;
    const r = this.viewer.container.getBoundingClientRect();
    const tip = this.el.tip;
    tip.textContent = text;
    tip.hidden = false;
    const left = Math.max(4, Math.min(x - r.left + 14, r.width - tip.offsetWidth - 6));
    const top = y - r.top + 16 + tip.offsetHeight > r.height ? y - r.top - tip.offsetHeight - 10 : y - r.top + 16;
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  }

  /** The value drawn under the cursor (a precise result on the full mesh), interpolated over the triangle hit. */
  private shownAt(hit: PickHit): number | null {
    if (!this.model || this.model.heatProxyOnly) return null;
    const g = hit.rec.entry.geometry;
    const heat = g.getAttribute('heat');
    const index = g.getIndex();
    if (!heat || !index) return null;
    const ids = [0, 1, 2].map((j) => index.getX(hit.triangle * 3 + j));
    const values = ids.map((id) => heat.getX(id));
    if (!values.every(hasValue)) return null;
    const pos = g.getAttribute('position');
    const local = hit.point.clone().applyMatrix4(hit.rec.mesh.matrixWorld.clone().invert());
    const [A, B, C] = ids.map((id) => new THREE.Vector3().fromBufferAttribute(pos, id));
    const w = THREE.Triangle.getBarycoord(local, A, B, C, new THREE.Vector3());
    if (!w) return values[0];
    return w.x * values[0] + w.y * values[1] + w.z * values[2];
  }

  /** Thickness under the cursor: a ray from the hit point along its smooth inward normal (as measured, no clean-up). */
  private thicknessAtHit(hit: PickHit): number {
    const g = hit.rec.entry.geometry;
    const bvh = g.boundsTree as MeshBVH | undefined;
    if (!bvh) return NO_VALUE;
    const local = hit.point.clone().applyMatrix4(hit.rec.mesh.matrixWorld.clone().invert());
    const index = g.getIndex()!;
    const pos = g.getAttribute('position');
    const nor = g.getAttribute('normal');
    const [a, b, c] = [0, 1, 2].map((j) => index.getX(hit.triangle * 3 + j));
    const A = new THREE.Vector3().fromBufferAttribute(pos, a);
    const B = new THREE.Vector3().fromBufferAttribute(pos, b);
    const C = new THREE.Vector3().fromBufferAttribute(pos, c);
    const n = new THREE.Vector3();
    if (nor) {
      const w = THREE.Triangle.getBarycoord(local, A, B, C, new THREE.Vector3()) ?? new THREE.Vector3(1 / 3, 1 / 3, 1 / 3);
      n.fromBufferAttribute(nor, a).multiplyScalar(w.x);
      n.addScaledVector(new THREE.Vector3().fromBufferAttribute(nor, b), w.y);
      n.addScaledVector(new THREE.Vector3().fromBufferAttribute(nor, c), w.z);
    }
    if (n.lengthSq() < 1e-20) THREE.Triangle.getNormal(A, B, C, n);
    const t = thicknessAt(bvh, local, n.normalize(), this.rayLimits(hit.rec.entry.data));
    return hasValue(t) ? t * this.nodeScale(hit.rec) : t;
  }

  private deviationAtHit(hit: PickHit): number {
    const c = this.comparison;
    const model = this.model;
    if (!c?.ref || !model) return NO_VALUE;
    const p = hit.point.clone().applyMatrix4(model.root.matrixWorld.clone().invert()).sub(c.origin);
    return signedDistance(c.ref, p, c.far);
  }

  dispose(): void {
    this.setModel(null);
    this.marks.dispose();
    this.ghostMaterial.dispose();
  }
}

/** `part` of `total` in per cent; never rounded to 100 % or 0 % unless it is. */
function share(part: number, total: number): string {
  if (part >= total) return '100%';
  if (part <= 0) return '0%';
  const p = (100 * part) / total;
  return `${(p > 99.9 ? Math.min(p, 99.99) : p < 0.1 ? Math.max(p, 0.01) : p).toFixed(p > 99.9 || p < 0.1 ? 2 : 1)}%`;
}

/** The heat map is on the proxies only: quick mode and some geometry has one. */
const onProxies = (entries: GeometryEntry[], mode: Mode) => mode === 'quick' && entries.some((e) => e.proxyVertices);

function join(parts: Float32Array[]): Float32Array {
  if (parts.length === 1) return parts[0];
  const out = new Float32Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
