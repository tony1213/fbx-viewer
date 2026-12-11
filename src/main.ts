import './style.css';
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { uniqueEdges } from './core/analysis/edges';
import { guessUnit, unitChoice, type NamedUnit } from './core/units';
import { CancelledError, ModelLoader } from './loader';
import { downloadModel, fileNameOf, pageAddress, resolveModelUrl, type DownloadProgress } from './remote';
import { loadSettings, saveSettings, saveUnit, savedUnit } from './settings';
import { runTask, type TaskHandle } from './tasks';
import { AnalysisPanel } from './ui/analysis-panel';
import { $, esc, fmtInt, fmtSize, fmtSeconds } from './ui/dom';
import { ExportPanel } from './ui/export-panel';
import { InfoPanel, sizeText } from './ui/info-panel';
import { ProcessPanel } from './ui/process';
import { Tools } from './ui/tools';
import { SceneTree } from './ui/tree';
import { screenshot } from './viewer/export';
import { setBackTint, SHADINGS, type Shading } from './viewer/materials';
import { Model, type NodeInfo } from './viewer/model';
import { pick } from './viewer/picking';
import { Viewer, type UpAxis, type ViewName } from './viewer/viewer';
import type { Stage, StageInfo } from './worker/protocol';

type LoadStage = Stage | 'download';

const STAGE_TEXT: Record<LoadStage, string> = {
  download: '正在读取文件…',
  read: '正在读取文件…',
  parse: '正在解析文件结构…',
  geometry: '正在转换网格…',
  build: '正在构建场景…',
};

const DETAIL_TEXT: Record<string, string> = {
  vertices: '顶点',
  index: '面',
  attributes: '属性',
  triangles: '三角化',
  split: '拆分顶点',
  positions: '顶点坐标',
  normals: '法线',
  colors: '顶点色',
  groups: '材质分组',
  metrics: '面积',
};

/** progress bar position at the start of each stage */
const STAGE_START: Record<LoadStage, number> = { download: 0, read: 0, parse: 0.12, geometry: 0.15, build: 0.95 };
/** share of the bar given to downloading a model opened from a link */
const DOWNLOAD_SHARE = 0.3;
/** reading a file into memory: rough speed for the time-based progress (bytes per ms) */
const READ_BYTES_PER_MS = 400_000;

/** Above this many triangles the view draws a simplified proxy while it moves. */
const LOD_MIN_TRIANGLES = 2_000_000;
/** triangles of all proxies together */
const PROXY_BUDGET = 600_000;
/** geometries up to this size get their BVH and edges on the main thread (no worker start-up) */
const SMALL_TRIANGLES = 150_000;

const VIEW_KEYS: Record<string, ViewName> = { '1': 'front', '2': 'back', '3': 'left', '4': 'right', '5': 'top', '6': 'bottom', '7': 'iso', '0': 'iso' };
const AXES = ['X', 'Y', 'Z'];
const isFbxName = (name: string) => /\.fbx$/i.test(name);

class App {
  readonly settings = loadSettings();
  readonly viewer: Viewer;
  private readonly loader = new ModelLoader();
  private readonly tree: SceneTree;
  private readonly info: InfoPanel;
  /** measuring, section and landmarks */
  readonly tools: Tools;
  /** simplify, placement, crop */
  readonly process: ProcessPanel;
  readonly exporter: ExportPanel;
  /** mesh check, thickness, deviation from another version */
  readonly analysis: AnalysisPanel;
  model: Model | null = null;
  private baseName = 'model';
  private loadTimer = 0;
  private toastTimer = 0;
  private loadSize = 0;
  private loadStage: LoadStage = 'download';
  private stageStart = 0;
  private stageFraction: number | null = null;
  /** Every load gets a number. 取消 or a newer load makes an older one stale: it no longer touches the UI. */
  private loadSeq = 0;
  private loadStart = 0;
  private download: AbortController | null = null;
  private downloaded: DownloadProgress | null = null;
  private downloadFraction = 0;
  private downloadShare = 0;
  /** background work for the current model (proxy, BVH, wireframe edges) */
  private readonly tasks = new Set<TaskHandle<unknown>>();
  private bg = { proxy: '', bvh: '', edges: '' };
  /** resolves once a background job finished (tests and ?debug wait on it) */
  backgroundDone: Promise<void> = Promise.resolve();

  private readonly el = {
    app: $('#app'),
    viewport: $('#viewport'),
    fileInput: $<HTMLInputElement>('#file-input'),
    empty: $('#empty-state'),
    drop: $('#drop-overlay'),
    loading: $('#loading'),
    loadingFile: $('#loading-file'),
    loadingStage: $('#loading-stage'),
    loadingTime: $('#loading-time'),
    progressBar: $('.progress-bar'),
    toast: $('#toast'),
    toastText: $('#toast-text'),
    helpPanel: $('#help-panel'),
    urlPanel: $<HTMLFormElement>('#url-panel'),
    urlInput: $<HTMLInputElement>('#url-input'),
    urlError: $('#url-error'),
    upAxis: $<HTMLSelectElement>('#up-axis'),
    shading: $<HTMLSelectElement>('#shading'),
    lodToggle: $<HTMLInputElement>('#lod-toggle'),
    search: $<HTMLInputElement>('#tree-search'),
    statusStats: $('#status-stats'),
    contextMenu: $('#context-menu'),
  };

  constructor() {
    this.viewer = new Viewer(this.el.viewport);
    this.viewer.setProjection(this.settings.projection);
    this.viewer.onInteract = () => this.hideContextMenu();
    this.viewer.pivotAt = (x, y) => (this.model ? (pick(this.viewer, this.model, x, y, this.tools.clip)?.point ?? null) : null);
    // big models: draw the proxies while the camera moves, the full meshes once it rests
    this.viewer.beforeRender.add(() => {
      const model = this.model;
      if (!model) return;
      model.setLowRes(this.settings.lod && this.viewer.moving);
      model.updateWireOpacity(this.viewer.worldPerPixel(this.viewer.controls.target));
    });
    this.tools = new Tools(this.viewer, {
      toast: (message, kind, timeout) => this.showToast(message, kind, timeout),
      updateBackTint: () => this.updateBackTint(),
      lookAt: (point) => this.viewer.setOrbitCenter(point),
      syncToolbar: () => this.syncToolbar(),
    });
    this.updateBackTint();
    this.process = new ProcessPanel(this.viewer, {
      toast: (message, kind, timeout) => this.showToast(message, kind, timeout),
      afterEdit: () => this.afterEdit(),
      afterTransform: () => this.afterTransform(),
      section: () => this.tools.section,
      closeSection: () => {
        if (this.tools.section?.enabled) this.tools.toggleSection();
      },
      syncToolbar: () => this.syncToolbar(),
      otherBusy: () => !!this.analysis?.busy,
    });
    this.exporter = new ExportPanel(this.viewer, {
      toast: (message, kind, timeout) => this.showToast(message, kind, timeout),
      syncToolbar: () => this.syncToolbar(),
    });
    this.analysis = new AnalysisPanel(this.viewer, {
      toast: (message, kind, timeout) => this.showToast(message, kind, timeout),
      afterEdit: () => this.afterEdit(),
      syncToolbar: () => this.syncToolbar(),
      clip: () => this.tools.clip,
      otherBusy: () => this.process.busy,
      heatChanged: () => this.exporter.render(),
    });

    this.tree = new SceneTree($('#tree'), {
      select: (n) => this.select(n, 'tree'),
      focus: (n) => this.focus(n),
      toggleVisible: (n) => this.setVisible(n, !n.visible),
      context: (n, x, y) => this.showContextMenu(n, x, y),
    });
    this.info = new InfoPanel(
      { model: $('#model-info'), selection: $('#selection-info') },
      {
        setUnit: (u) => this.setUnit(u),
        focus: (n) => this.focus(n),
        toggleVisible: (n) => this.setVisible(n, !n.visible),
        isolate: (n) => this.isolate(n),
      },
    );

    this.bindToolbar();
    this.bindViewport();
    this.bindKeyboard();
    this.bindDragDrop();
    this.bindUrlPanel();
    this.syncToolbar();
    this.openFromAddress();
  }

  // ---------------------------------------------------------------------------
  // loading
  // ---------------------------------------------------------------------------

  /** Opens the FBX among `files`; the other files are its textures. */
  private async openFiles(files: File[]): Promise<void> {
    const fbx = files.find((f) => isFbxName(f.name)) ?? (files.length === 1 ? files[0] : undefined);
    if (!fbx) {
      this.showToast('没有找到 FBX 文件。请选择 .fbx 文件（贴图可以和它一起选）。', 'error');
      return;
    }
    const textures = new Map<string, Blob>();
    for (const f of files) if (f !== fbx) textures.set(f.name.toLowerCase(), f);
    const seq = this.beginLoad(fbx.name, fbx.size, false);
    try {
      if (await this.openSource(seq, fbx.name, fbx.size, fbx, textures)) this.setAddressModel(null);
    } catch (e) {
      this.failLoad(seq, e);
    }
  }

  /** ?model=<url>&name=<file name> opens a model from the web on start-up (shared links, tests). */
  private openFromAddress(): void {
    const params = new URLSearchParams(location.search);
    const model = params.get('model');
    if (!model) return;
    try {
      const url = resolveModelUrl(model, location.href);
      void this.openUrl(url, params.get('name') || fileNameOf(url));
    } catch (e) {
      this.showError(e);
    }
  }

  /** Downloads and opens a model. `share`: once it is shown, its address goes into the address bar. */
  private async openUrl(url: URL, name: string, share = false): Promise<void> {
    const seq = this.beginLoad(name, 0, true);
    const download = new AbortController();
    this.download = download;
    try {
      const buffer = await downloadModel(url, download.signal, (p) => (this.downloaded = p));
      if (seq !== this.loadSeq) return;
      this.download = null;
      if ((await this.openSource(seq, name, buffer.byteLength, buffer, new Map())) && share) this.setAddressModel(url.href);
    } catch (e) {
      this.failLoad(seq, e);
    }
  }

  /** Parses a file (a local File, or downloaded bytes) and shows it. False when the load went stale. */
  private async openSource(seq: number, name: string, size: number, source: Blob | ArrayBuffer, textures: Map<string, Blob>): Promise<boolean> {
    this.downloaded = null;
    this.showLoading(name, size);
    this.setStage('read');
    const result = await this.loader.load(source, (stage, info) => this.setStage(stage, info));
    if (seq !== this.loadSeq) return false;
    this.setStage('build');
    await new Promise((r) => setTimeout(r, 0));
    if (seq !== this.loadSeq) return false;
    const saved = savedUnit(name, size);
    const unit = saved ? unitChoice(saved) : guessUnit(result.global, result.application);
    const model = new Model(result, name, size, unit, textures);
    this.setModel(model);
    // the first frame is drawn before the load counts as done
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    model.loadMs = performance.now() - this.loadStart;
    this.info.showModel(model);
    this.hideLoading();
    if (!result.meshes.length) this.showToast('文件里没有可以显示的网格。', 'error');
    this.startBackground(model);
    return true;
  }

  private beginLoad(name: string, size: number, remote: boolean): number {
    this.abortLoad();
    this.loadStart = performance.now();
    this.downloadShare = remote ? DOWNLOAD_SHARE : 0;
    this.downloaded = remote ? { loaded: 0, total: null } : null;
    this.downloadFraction = 0;
    this.showLoading(name, size);
    this.setStage('download');
    return this.loadSeq;
  }

  /** 取消, or a newer load: stops the download / parse in progress, whose promises then go stale. */
  private abortLoad(): void {
    this.loadSeq++;
    this.download?.abort();
    this.download = null;
    this.loader.cancel();
    this.hideLoading();
  }

  private failLoad(seq: number, e: unknown): void {
    if (seq !== this.loadSeq) return;
    this.download = null;
    this.hideLoading();
    if (!(e instanceof CancelledError)) this.showError(e);
  }

  private setAddressModel(model: string | null): void {
    const href = pageAddress(location.href, model);
    if (href !== location.href) history.replaceState(history.state, '', href);
  }

  private setModel(model: Model): void {
    this.disposeModel();
    this.model = model;
    this.baseName = model.fileName.replace(/\.[^.]+$/, '') || 'model';
    this.viewer.scene.add(model.root, model.helpers);
    model.setShading(this.settings.shading);
    model.materials.onChange = () => {
      this.viewer.requestRender();
      if (this.model === model) this.info.showModel(model);
    };
    const g = model.result.global;
    const up = `${g.upAxisSign < 0 ? '-' : '+'}${AXES[g.upAxis] ?? 'Y'}` as UpAxis;
    this.viewer.setUpAxis(up);
    const box = model.boxOf(model.tree, false);
    this.viewer.setBounds(box);
    this.viewer.fit(box, this.startDirection(), false);

    this.tree.setModel(model);
    this.tools.setModel(model);
    this.process.setModel(model);
    this.exporter.setModel(model);
    this.analysis.setModel(model);
    this.el.search.value = '';
    this.info.showSelection(model, null);
    this.bg = { proxy: '', bvh: '', edges: '' };
    this.info.setBackground('');
    this.info.showModel(model);
    this.el.app.classList.remove('no-model');
    this.el.empty.hidden = true;
    document.title = `${model.fileName} - FBX 查看器`;
    this.updateStatus();
    this.syncToolbar();
    this.viewer.requestRender();
  }

  /** Opening view: three-quarter front, slightly from above (faces and figures look best like this). */
  private startDirection(): THREE.Vector3 {
    const v = this.viewer;
    return v.viewDirection('front').multiplyScalar(1).addScaledVector(v.viewDirection('right'), 0.5).addScaledVector(v.viewDirection('top'), 0.3).normalize();
  }

  updateStatus(): void {
    const model = this.model;
    if (!model) {
      this.el.statusStats.textContent = '';
      return;
    }
    const box = model.boxOf(model.tree, false);
    const edited = model.edited ? '（已编辑）' : '';
    this.el.statusStats.textContent = `${fmtInt(model.result.stats.meshNodes)} 个网格 · ${fmtInt(model.totals.triangles)} 个三角面${edited}${box.isEmpty() ? '' : ` · ${sizeText(model, box)}`}`;
  }

  private disposeModel(): void {
    for (const t of this.tasks) t.cancel();
    this.tasks.clear();
    this.tools.setModel(null);
    this.process.setModel(null);
    this.exporter.setModel(null);
    this.analysis.setModel(null);
    this.model?.dispose();
    this.model = null;
    this.tree.setModel(null);
    this.info.showModel(null);
    this.info.showSelection(null, null);
  }

  private showLoading(name: string, size: number): void {
    this.el.loading.hidden = false;
    this.el.loadingFile.textContent = size ? `${name}（${fmtSize(size)}）` : name;
    this.loadSize = size;
    window.clearInterval(this.loadTimer);
    const tick = () => {
      this.el.loadingTime.textContent = `已用 ${fmtSeconds(performance.now() - this.loadStart)}`;
      this.updateProgress();
    };
    tick();
    this.loadTimer = window.setInterval(tick, 200);
  }

  private setStage(stage: LoadStage, info: StageInfo = {}): void {
    if (stage !== this.loadStage) this.stageStart = performance.now();
    this.loadStage = stage;
    this.stageFraction = info.progress ?? null;
    const detail = info.detail ? DETAIL_TEXT[info.detail] : '';
    this.el.loadingStage.textContent = stage === 'geometry' && detail ? `正在转换网格：${detail}…` : STAGE_TEXT[stage];
    this.updateProgress();
  }

  private updateProgress(): void {
    let p: number;
    const d = this.downloaded;
    if (this.loadStage === 'download' && d) {
      if (d.total) this.downloadFraction = Math.max(this.downloadFraction, Math.min(1, d.loaded / d.total));
      this.el.loadingStage.textContent = d.loaded
        ? `正在下载：${fmtSize(d.loaded)}${d.total ? ` / ${fmtSize(d.total)}（${Math.round((100 * d.loaded) / d.total)}%）` : ''}`
        : '正在下载…';
      p = this.downloadShare * this.downloadFraction;
    } else {
      const stage = this.loadStage;
      p = STAGE_START[stage];
      if (stage === 'read') {
        const estimate = 200 + this.loadSize / READ_BYTES_PER_MS;
        p += (STAGE_START.parse - p) * Math.min(0.95, (performance.now() - this.stageStart) / estimate);
      } else if (stage === 'geometry' && this.stageFraction !== null) {
        p += (STAGE_START.build - p) * this.stageFraction;
      }
      p = this.downloadShare + (1 - this.downloadShare) * p;
    }
    this.el.progressBar.style.width = `${(p * 100).toFixed(1)}%`;
  }

  private hideLoading(): void {
    window.clearInterval(this.loadTimer);
    this.el.loading.hidden = true;
  }

  // ---------------------------------------------------------------------------
  // background work: interaction proxy, BVH, wireframe edges
  // ---------------------------------------------------------------------------

  private track<T>(handle: TaskHandle<T>): Promise<T> {
    this.tasks.add(handle as TaskHandle<unknown>);
    return handle.promise.finally(() => this.tasks.delete(handle as TaskHandle<unknown>));
  }

  private setBg(key: 'proxy' | 'bvh' | 'edges', text: string): void {
    this.bg[key] = text;
    this.info.setBackground([this.bg.proxy, this.bg.bvh, this.bg.edges].filter(Boolean).join('<br>'));
  }

  /**
   * Derives what the shown meshes still lack: interaction proxies, BVHs (and wireframe edges when shown). Runs after
   * loading and after every edit; a newer run cancels the jobs of the one before.
   */
  startBackground(model: Model): void {
    for (const t of this.tasks) t.cancel();
    this.tasks.clear();
    this.backgroundDone = this.runBackground(model).catch((e) => {
      if (!(e instanceof CancelledError) && this.model === model) this.showError(e);
    });
  }

  private async runBackground(model: Model): Promise<void> {
    const total = model.totals.triangles;
    if (total >= LOD_MIN_TRIANGLES) await this.buildProxies(model, total);
    else if (!model.hasProxy) this.setBg('proxy', '');
    await this.buildBvhs(model);
    if (model.wireframe) await this.buildEdges(model);
  }

  private async buildProxies(model: Model, total: number): Promise<void> {
    const ratio = PROXY_BUDGET / total;
    const big = model.geometries.filter((e) => !e.proxy && e.data.stats.triangles * ratio < e.data.stats.triangles * 0.6 && e.data.stats.triangles > 50_000);
    if (!big.length) return;
    const start = performance.now();
    for (const [i, e] of big.entries()) {
      if (this.model !== model) return;
      this.setBg('proxy', `交互代理：生成中（${i + 1}/${big.length}）…`);
      const { data: d, geometry } = e;
      const r = await this.track(
        runTask({ kind: 'proxy', position: d.position, index: d.index, groups: d.groups, targetTriangles: Math.max(2000, Math.round(d.stats.triangles * ratio)) }),
      );
      if (this.model !== model) return;
      model.setProxy(e, geometry, r.index, r.groups, r.edges);
    }
    const proxied = model.geometries.reduce((s, e) => s + (e.proxy ? e.proxy.index!.count / 3 : 0), 0);
    this.setBg('proxy', `交互代理：${fmtInt(proxied)} 面（${fmtSeconds(performance.now() - start)}）`);
    this.viewer.requestRender();
  }

  private async buildBvhs(model: Model): Promise<void> {
    const start = performance.now();
    const list = model.geometries.filter((e) => !e.geometry.boundsTree && e.data.index.length).sort((a, b) => b.data.stats.triangles - a.data.stats.triangles);
    if (list.length) {
      const totalTris = list.reduce((s, e) => s + e.data.stats.triangles, 0) || 1;
      let doneTris = 0;
      for (const e of list) {
        if (this.model !== model) return;
        const { data, geometry } = e;
        const tris = data.stats.triangles;
        const report = (p: number) => this.setBg('bvh', `拾取加速：建立中 ${Math.round(((doneTris + p * tris) / totalTris) * 100)}%`);
        report(0);
        if (tris <= SMALL_TRIANGLES) {
          // small meshes: build right here between frames
          await new Promise((r) => setTimeout(r, 0));
          if (this.model !== model || e.geometry !== geometry) return;
          geometry.boundsTree = new MeshBVH(geometry, { indirect: true, verbose: false });
        } else {
          const r = await this.track(runTask({ kind: 'bvh', position: data.position, index: data.index }, { onProgress: report }));
          if (this.model !== model) return;
          model.setBvh(e, geometry, r);
        }
        doneTris += tris;
      }
      this.setBg('bvh', `拾取加速：已就绪（${fmtSeconds(performance.now() - start)}）`);
    }
    if (model.bvhReady) this.tools.onBvhReady();
    this.process.render();
    this.analysis.render();
  }

  /** The meshes changed (simplify, crop, undo): derive again what they need, refresh what shows them. */
  private afterEdit(): void {
    const model = this.model;
    if (!model) return;
    this.analysis.invalidate();
    this.startBackground(model);
    this.tools.refresh();
    this.info.showModel(model);
    this.info.refreshSelection();
    this.updateStatus();
    this.process.render();
    this.exporter.render();
    this.viewer.requestRender();
  }

  /** The user's placement of the model changed (centre, rotate, mirror, scale). */
  private afterTransform(): void {
    const model = this.model;
    if (!model) return;
    this.viewer.setBounds(model.boxOf(model.tree, false));
    this.tools.refresh();
    this.info.showModel(model);
    this.info.refreshSelection();
    this.updateStatus();
    this.exporter.render();
    this.analysis.placementChanged();
    this.viewer.requestRender();
  }

  /** Full-resolution wireframe edges, computed the first time the wireframe is shown. */
  private async buildEdges(model: Model): Promise<void> {
    const missing = model.missingEdges();
    if (!missing.length) return;
    const start = performance.now();
    for (const e of missing) {
      if (this.model !== model) return;
      this.setBg('edges', `线框：计算中（${model.geometries.length - model.missingEdges().length + 1}/${model.geometries.length}）…`);
      const { data, geometry } = e;
      let pairs: Uint32Array;
      if (data.stats.triangles <= SMALL_TRIANGLES) pairs = uniqueEdges(data.index, data.position.length / 3).pairs;
      else pairs = (await this.track(runTask({ kind: 'edges', index: data.index, vertexCount: data.position.length / 3 }))).pairs;
      if (this.model !== model) return;
      model.setEdges(e, geometry, pairs);
      this.viewer.requestRender();
    }
    const edges = model.geometries.reduce((s, e) => s + (e.edges?.index?.count ?? 0) / 2, 0);
    this.setBg('edges', `线框：${fmtInt(edges)} 条边（${fmtSeconds(performance.now() - start)}）`);
  }

  // ---------------------------------------------------------------------------
  // toolbar
  // ---------------------------------------------------------------------------

  private bindToolbar(): void {
    document.addEventListener('click', (e) => {
      const btn = (e.target as Element).closest<HTMLElement>('[data-action]');
      if (btn && !(btn as HTMLButtonElement).disabled) this.runAction(btn.dataset.action!, btn);
    });
    document.querySelectorAll<HTMLElement>('[data-view]').forEach((b) => b.addEventListener('click', () => this.setView(b.dataset.view as ViewName)));
    this.el.upAxis.addEventListener('change', () => this.setUpAxis(this.el.upAxis.value as UpAxis));
    this.el.shading.addEventListener('change', () => this.setShading(this.el.shading.value as Shading));
    this.el.lodToggle.addEventListener('change', () => {
      this.settings.lod = this.el.lodToggle.checked;
      saveSettings(this.settings);
    });
    this.el.fileInput.addEventListener('change', () => {
      const files = Array.from(this.el.fileInput.files ?? []);
      this.el.fileInput.value = '';
      if (files.length) void this.openFiles(files);
    });
    this.el.search.addEventListener('input', () => this.tree.setFilter(this.el.search.value));
  }

  private runAction(action: string, el: HTMLElement): void {
    switch (action) {
      case 'open':
        this.el.fileInput.click();
        return;
      case 'fit':
        return this.fitAll();
      case 'projection':
        return this.toggleProjection();
      case 'wireframe':
        return this.toggleWireframe();
      case 'xray':
        return this.toggleXray();
      case 'backface':
        return this.toggleBackface();
      case 'screenshot':
        void this.doScreenshot();
        return;
      case 'help':
        this.el.helpPanel.hidden = !this.el.helpPanel.hidden;
        return;
      case 'expand-all':
        return this.tree.expandAll(true);
      case 'collapse-all':
        return this.tree.expandAll(false);
      case 'show-all':
        return this.showAll();
      case 'open-url':
        return this.toggleUrlPanel(true);
      case 'close-url':
        return this.toggleUrlPanel(false);
      case 'cancel-load':
        return this.abortLoad();
      case 'close-toast':
        return this.hideToast();
      default:
        if (!this.tools.runAction(action) && !this.process.runAction(action, el) && !this.analysis.runAction(action)) this.exporter.runAction(action);
    }
  }

  private syncToolbar(): void {
    const set = (action: string, on: boolean) => document.querySelectorAll(`.toolbar [data-action="${action}"]`).forEach((b) => b.classList.toggle('active', on));
    set('projection', this.viewer.projection === 'orthographic');
    set('wireframe', !!this.model?.wireframe);
    set('xray', !!this.model?.xray);
    set('backface', this.settings.backface);
    set('measure', this.tools.active === 'measure');
    set('landmarks', this.tools.active === 'landmarks');
    set('section', !!this.tools.section?.enabled);
    set('process', !!this.process?.open);
    set('export', !!this.exporter?.open);
    set('analysis', !!this.analysis?.open);
    // the crop button follows the section; edits and analysis wait for each other
    this.process?.render();
    this.analysis?.render();
    this.el.upAxis.value = this.viewer.upAxis;
    this.el.shading.value = this.settings.shading;
    this.el.lodToggle.checked = this.settings.lod;
  }

  private setShading(s: Shading): void {
    this.settings.shading = s;
    saveSettings(this.settings);
    this.model?.setShading(s);
    this.syncToolbar();
    this.viewer.requestRender();
  }

  private toggleWireframe(): void {
    const model = this.model;
    if (!model) return;
    model.setWireframe(!model.wireframe);
    if (model.wireframe) {
      this.buildEdges(model).catch((e) => {
        if (!(e instanceof CancelledError) && this.model === model) this.showError(e);
      });
    }
    this.syncToolbar();
    this.viewer.requestRender();
  }

  private toggleXray(): void {
    if (!this.model) return;
    this.model.setXray(!this.model.xray);
    this.syncToolbar();
    this.viewer.requestRender();
  }

  private toggleBackface(): void {
    this.settings.backface = !this.settings.backface;
    saveSettings(this.settings);
    this.updateBackTint();
    this.syncToolbar();
  }

  /** While a section is on, back faces are the cut surface; otherwise red when the highlight is on. */
  private updateBackTint(): void {
    setBackTint(this.tools.section?.enabled ? 'section' : this.settings.backface ? 'highlight' : 'off');
    this.viewer.requestRender();
  }

  private setUnit(u: NamedUnit): void {
    const model = this.model;
    if (!model) return;
    model.unit = unitChoice(u);
    saveUnit(model.fileName, model.fileSize, u);
    this.info.showModel(model);
    this.info.refreshSelection();
    this.updateStatus();
    this.tools.refresh();
    this.process.render();
    this.exporter.render();
    this.analysis.unitChanged();
  }

  // ---------------------------------------------------------------------------
  // view
  // ---------------------------------------------------------------------------

  private visibleBox(): THREE.Box3 {
    const model = this.model!;
    const box = model.boxOf(model.tree, true);
    return box.isEmpty() ? model.boxOf(model.tree, false) : box;
  }

  private fitAll(): void {
    if (this.model) this.viewer.fit(this.visibleBox());
  }

  private setView(name: ViewName): void {
    if (this.model) this.viewer.fit(this.visibleBox(), this.viewer.viewDirection(name));
  }

  private focus(node: NodeInfo): void {
    const model = this.model;
    if (!model) return;
    let box = model.boxOf(node, true);
    if (box.isEmpty()) box = model.boxOf(node, false);
    if (!box.isEmpty()) this.viewer.fit(box);
  }

  private setUpAxis(axis: UpAxis): void {
    this.viewer.setUpAxis(axis);
    if (this.model) this.setView('iso');
    this.syncToolbar();
  }

  private toggleProjection(): void {
    const p = this.viewer.projection === 'perspective' ? 'orthographic' : 'perspective';
    this.viewer.setProjection(p);
    this.settings.projection = p;
    saveSettings(this.settings);
    this.syncToolbar();
  }

  // ---------------------------------------------------------------------------
  // selection, visibility
  // ---------------------------------------------------------------------------

  private select(node: NodeInfo | null, source: 'tree' | 'view'): void {
    const model = this.model;
    if (!model) return;
    model.setSelected(node);
    this.tree.refresh();
    if (node && source !== 'tree') this.tree.reveal(node);
    this.info.showSelection(model, node);
    this.viewer.requestRender();
  }

  private setVisible(node: NodeInfo, visible: boolean): void {
    if (!this.model) return;
    this.model.setVisible(node, visible);
    this.afterVisibilityChange();
  }

  private isolate(node: NodeInfo): void {
    if (!this.model) return;
    this.model.isolate(node);
    this.afterVisibilityChange();
  }

  private showAll(): void {
    if (!this.model) return;
    this.model.showAll();
    this.afterVisibilityChange();
  }

  private afterVisibilityChange(): void {
    this.tree.refresh();
    this.info.refreshSelection();
    this.tools.refresh();
    this.process.render();
    this.exporter.render();
    this.analysis.render();
    this.viewer.requestRender();
  }

  // ---------------------------------------------------------------------------
  // viewport input
  // ---------------------------------------------------------------------------

  private bindViewport(): void {
    const canvas = this.viewer.renderer.domElement;
    let down: { x: number; y: number; button: number } | null = null;
    canvas.addEventListener('pointerdown', (e) => {
      down = { x: e.clientX, y: e.clientY, button: e.button };
      this.hideContextMenu();
    });
    canvas.addEventListener('pointerup', (e) => {
      const d = down;
      down = null;
      if (!d || d.button !== 0 || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4) return;
      this.onCanvasClick(e);
    });
    canvas.addEventListener('pointermove', (e) => {
      this.tools.handleMove(e);
      this.analysis.handleMove(e);
    });
    canvas.addEventListener('pointerleave', () => {
      this.tools.handleLeave();
      this.analysis.handleLeave();
    });
    canvas.addEventListener('dblclick', (e) => {
      if (!this.model) return;
      const hit = pick(this.viewer, this.model, e.clientX, e.clientY, this.tools.clip);
      if (hit) this.viewer.setOrbitCenter(hit.point);
    });
  }

  private onCanvasClick(e: PointerEvent): void {
    const model = this.model;
    if (!model) return;
    if (this.tools.handleClick(e)) return;
    const hit = pick(this.viewer, model, e.clientX, e.clientY, this.tools.clip);
    if (!hit && !model.bvhReady) return; // picking not ready yet: keep the selection
    this.select(hit ? hit.rec.node : null, 'view');
  }

  private bindKeyboard(): void {
    window.addEventListener('keydown', (e) => {
      const target = e.target as HTMLElement;
      if (target.closest?.('input, select, textarea')) {
        if (e.key === 'Escape') target.blur();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'Escape') {
        this.onEscape();
        return;
      }
      const model = this.model;
      if (!model) return;
      const sel = model.selected;
      if (this.tools.handleKey(e)) {
        e.preventDefault();
        return;
      }
      if (VIEW_KEYS[e.key]) {
        this.setView(VIEW_KEYS[e.key]);
        e.preventDefault();
        return;
      }
      switch (e.key.toLowerCase()) {
        case 'f':
          this.fitAll();
          break;
        case 'z':
          if (sel) this.focus(sel);
          break;
        case 'h':
          if (e.shiftKey) this.showAll();
          else if (sel && sel !== model.tree) this.setVisible(sel, !sel.visible);
          break;
        case 'i':
          if (sel && sel !== model.tree) this.isolate(sel);
          break;
        case 's': {
          const i = SHADINGS.indexOf(this.settings.shading);
          this.setShading(SHADINGS[(i + (e.shiftKey ? SHADINGS.length - 1 : 1)) % SHADINGS.length]);
          break;
        }
        case 'w':
          this.toggleWireframe();
          break;
        case 'x':
          this.toggleXray();
          break;
        case 'b':
          this.toggleBackface();
          break;
        case 'p':
          this.toggleProjection();
          break;
        default:
          return;
      }
      e.preventDefault();
    });
  }

  private onEscape(): void {
    this.hideContextMenu();
    if (!this.el.urlPanel.hidden) {
      this.toggleUrlPanel(false);
      return;
    }
    if (!this.el.helpPanel.hidden) {
      this.el.helpPanel.hidden = true;
      return;
    }
    if (this.tools.handleEscape()) return;
    if (this.model?.selected) this.select(null, 'view');
  }

  private bindDragDrop(): void {
    let depth = 0;
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');
    window.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth++;
      this.el.drop.hidden = false;
    });
    window.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer!.dropEffect = 'copy';
    });
    window.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) this.el.drop.hidden = true;
    });
    window.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      this.el.drop.hidden = true;
      const files = Array.from(e.dataTransfer!.files);
      if (files.length) void this.openFiles(files);
    });
  }

  /** 「打开链接」: paste a model's web address. */
  private bindUrlPanel(): void {
    const { urlPanel, urlInput, urlError } = this.el;
    urlPanel.addEventListener('submit', (e) => {
      e.preventDefault();
      this.submitUrl();
    });
    urlPanel.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.toggleUrlPanel(false);
    });
    urlInput.addEventListener('input', () => (urlError.hidden = true));
  }

  private toggleUrlPanel(open: boolean): void {
    const { urlPanel, urlInput, urlError } = this.el;
    urlPanel.hidden = !open;
    urlError.hidden = true;
    if (!open) return;
    if (!urlInput.value) {
      const model = new URLSearchParams(location.search).get('model');
      try {
        if (model) urlInput.value = resolveModelUrl(model, location.href).href;
      } catch {
        /* not a usable address: leave the field empty */
      }
    }
    urlInput.focus();
    urlInput.select();
  }

  private submitUrl(): void {
    let url: URL;
    try {
      url = resolveModelUrl(this.el.urlInput.value, location.href, true);
    } catch (e) {
      this.el.urlError.textContent = e instanceof Error ? e.message : String(e);
      this.el.urlError.hidden = false;
      return;
    }
    this.toggleUrlPanel(false);
    void this.openUrl(url, fileNameOf(url), true);
  }

  // ---------------------------------------------------------------------------
  // context menu, toasts, screenshot
  // ---------------------------------------------------------------------------

  private showContextMenu(node: NodeInfo, x: number, y: number): void {
    const menu = this.el.contextMenu;
    const root = node === this.model?.tree;
    menu.innerHTML =
      `<button data-cm="focus">缩放至 <span class="muted">${esc(node.label)}</span></button>` +
      (root ? '' : `<button data-cm="toggle">${node.visible ? '隐藏' : '显示'}</button><button data-cm="isolate">仅显示此项</button>`) +
      `<hr><button data-cm="show-all">全部显示</button>`;
    menu.hidden = false;
    const r = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
    menu.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
    menu.onclick = (e) => {
      const b = (e.target as Element).closest<HTMLElement>('[data-cm]');
      if (!b) return;
      this.hideContextMenu();
      switch (b.dataset.cm) {
        case 'focus':
          return this.focus(node);
        case 'toggle':
          return this.setVisible(node, !node.visible);
        case 'isolate':
          return this.isolate(node);
        case 'show-all':
          return this.showAll();
      }
    };
    const close = (ev: PointerEvent) => {
      if (!menu.contains(ev.target as Node)) this.hideContextMenu();
    };
    setTimeout(() => document.addEventListener('pointerdown', close, { once: true }), 0);
  }

  private hideContextMenu(): void {
    this.el.contextMenu.hidden = true;
  }

  showError(e: unknown): void {
    console.error(e);
    this.showToast(e instanceof Error ? e.message : String(e), 'error');
  }

  showToast(message: string, kind: 'error' | 'info', timeout = 0): void {
    this.el.toastText.textContent = message;
    this.el.toast.classList.toggle('info', kind === 'info');
    this.el.toast.hidden = false;
    window.clearTimeout(this.toastTimer);
    if (timeout) this.toastTimer = window.setTimeout(() => this.hideToast(), timeout);
  }

  private hideToast(): void {
    this.el.toast.hidden = true;
  }

  private async doScreenshot(): Promise<void> {
    if (!this.model) return;
    try {
      this.model.setLowRes(false);
      await screenshot(this.viewer, this.baseName);
      this.showToast('截图已开始下载（PNG）', 'info', 2500);
    } catch (e) {
      this.showError(e);
    }
  }
}

const app = new App();
// ?debug exposes internals for automated UI tests
if (new URLSearchParams(location.search).has('debug')) {
  Object.assign(window, { fbxViewer: app, fbxViewerPick: (x: number, y: number) => pick(app.viewer, app.model!, x, y, app.tools.clip) });
}
