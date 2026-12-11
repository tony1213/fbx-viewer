import { formatArea, formatLength, MM_PER, UNIT_NAMES, type NamedUnit } from '../core/units';
import { kindLabel, type Model, type NodeInfo } from '../viewer/model';
import { esc, fmtInt, fmtSeconds, fmtSize } from './dom';

export interface InfoEvents {
  setUnit(unit: NamedUnit): void;
  focus(node: NodeInfo): void;
  toggleVisible(node: NodeInfo): void;
  isolate(node: NodeInfo): void;
}

const AXES = ['X', 'Y', 'Z'];

/** "7500" → "7.5", "7400" → "7.4" */
const versionText = (v: number) => `${Math.floor(v / 1000)}.${Math.floor((v % 1000) / 100)}`;

/** Size of a world box in mm: "173.12 × 215.46 × 182.99 mm". */
export function sizeText(model: Model, box: { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } }): string {
  const mm = model.mm;
  const d = [box.max.x - box.min.x, box.max.y - box.min.y, box.max.z - box.min.z].map((v) => v * mm);
  const unit = Math.max(...d) >= 10_000 ? 'm' : 'mm';
  const parts = d.map((v) => formatLength(v).replace(/ (mm|m)$/, ''));
  if (unit === 'm') return `${parts.join(' × ')} m`;
  return `${parts.join(' × ')} mm`;
}

export class InfoPanel {
  private model: Model | null = null;
  private selection: NodeInfo | null = null;
  private background = '';

  constructor(
    private readonly el: { model: HTMLElement; selection: HTMLElement },
    private readonly events: InfoEvents,
  ) {
    el.model.addEventListener('change', (e) => {
      const t = e.target as HTMLSelectElement;
      if (t.id === 'unit-select') this.events.setUnit(t.value as NamedUnit);
    });
    el.selection.addEventListener('click', (e) => {
      const b = (e.target as Element).closest<HTMLElement>('[data-sel]');
      const n = this.selection;
      if (!b || !n) return;
      if (b.dataset.sel === 'focus') this.events.focus(n);
      else if (b.dataset.sel === 'hide') this.events.toggleVisible(n);
      else if (b.dataset.sel === 'isolate') this.events.isolate(n);
    });
  }

  /** Status of background work (proxy, BVH), shown at the bottom of the model card. */
  setBackground(text: string): void {
    this.background = text;
    const el = this.el.model.querySelector('#bg-status');
    if (el) el.innerHTML = text;
    else if (this.model) this.showModel(this.model);
  }

  showModel(model: Model | null): void {
    this.model = model;
    if (!model) {
      this.el.model.innerHTML = '<p class="muted">尚未打开文件。</p>';
      return;
    }
    const r = model.result;
    const box = model.boxOf(model.tree, false);
    const counts = model.countsOf(model.tree);
    const mm = model.mm;
    const g = r.global;
    const up = `${g.upAxisSign < 0 ? '−' : '+'}${AXES[g.upAxis] ?? 'Y'}`;
    const unitOptions = (Object.keys(UNIT_NAMES) as NamedUnit[])
      .map((u) => `<option value="${u}"${model.unit.unit === u ? ' selected' : ''}>${UNIT_NAMES[u]}（${u}）</option>`)
      .join('');
    const custom = model.unit.unit === 'custom' ? `<option value="custom" selected>文件设定（1 单位 = ${formatLength(mm, 3)}）</option>` : '';
    const declared = r.global.unitScaleFactor;
    const declaredName = Object.entries(MM_PER).find(([, v]) => Math.abs(v - declared * 10) < 1e-9)?.[0] as NamedUnit | undefined;
    const declaredText = declaredName ? UNIT_NAMES[declaredName] : `${declared} 厘米`;
    const unitNote =
      model.unit.source === 'zbrush'
        ? `文件标注为${declaredText}，但 ZBrush 导出的模型通常按毫米制作，已按毫米显示。不对时请在上面改。`
        : model.unit.source === 'user'
          ? `已手动指定（文件标注为${declaredText}），会按文件记住。`
          : `按文件设置（${declaredText}）。`;
    const attrs: string[] = [];
    const meshes = r.meshes;
    if (meshes.some((m) => m.color)) attrs.push('顶点色');
    if (meshes.some((m) => m.uv)) attrs.push('UV');
    attrs.push(meshes.every((m) => m.fileNormals) ? '法线（文件自带）' : meshes.some((m) => m.fileNormals) ? '法线（部分为计算所得）' : '法线（计算所得）');
    const s = r.stats;
    const others: string[] = [];
    if (s.cameras) others.push(`${s.cameras} 个相机`);
    if (s.lights) others.push(`${s.lights} 个灯光`);
    if (s.bones) others.push(`${s.bones} 个骨骼`);
    if (s.blendShapes) others.push(`${s.blendShapes} 个 BlendShape 通道`);
    if (s.animationCurves) others.push(`${fmtInt(s.animationCurves)} 条动画曲线`);
    const missing = model.materials.missingTextures;
    const edited = model.edited;
    const totals = model.totals;
    const polygons = s.polygons !== s.triangles ? `（${fmtInt(s.polygons)} 个多边形）` : '';
    const notices: string[] = [];
    if (r.unsupported.length) notices.push(`文件含${r.unsupported.join('、')}，当前只显示静态网格（绑定姿势）。`);
    if (missing.length) notices.push(`缺少贴图：${missing.slice(0, 4).map(esc).join('、')}${missing.length > 4 ? ` 等 ${missing.length} 个` : ''}。可以把贴图文件和 FBX 一起拖进来。`);
    const warnings = r.warnings.slice(0, 6).map((w) => `<li>${esc(w)}</li>`).join('');

    this.el.model.innerHTML = `
      <dl>
        <dt>文件</dt><dd>${esc(model.fileName)}${model.fileSize ? `<span class="muted">（${fmtSize(model.fileSize)}）</span>` : ''}</dd>
        <dt>格式</dt><dd>${r.binary ? '二进制' : 'ASCII'} FBX ${versionText(r.version)}</dd>
        ${r.application || r.creator ? `<dt>来源</dt><dd>${esc(r.application || r.creator)}</dd>` : ''}
        <dt>单位</dt><dd><select id="unit-select" class="inline-select" aria-label="文件单位">${custom}${unitOptions}</select></dd>
        <dd class="span note">${esc(unitNote)}</dd>
        <dt>上方向</dt><dd>${up}</dd>
        <dt>尺寸</dt><dd>${box.isEmpty() ? '—' : sizeText(model, box)}</dd>
        <dt>网格</dt><dd>${fmtInt(s.meshNodes)} 个</dd>
        <dt>顶点</dt><dd>${edited ? `${fmtInt(totals.vertices)}<span class="muted">（原始 ${fmtInt(s.vertices)}）</span>` : fmtInt(s.vertices)}</dd>
        <dt>三角面</dt><dd>${edited ? `${fmtInt(totals.triangles)}<span class="muted">（原始 ${fmtInt(s.triangles)}）</span>` : `${fmtInt(s.triangles)}${polygons}`}</dd>
        <dt>表面积</dt><dd>${formatArea(counts.area * mm * mm)}</dd>
        <dt>属性</dt><dd>${attrs.join(' · ')}</dd>
        <dt>材质</dt><dd>${s.materials} 个${s.textures ? ` · 贴图 ${s.textures} 个${s.embeddedTextures ? `（内嵌 ${s.embeddedTextures}）` : ''}` : ''}</dd>
        ${others.length ? `<dt>其他</dt><dd>${others.join(' · ')}</dd>` : ''}
        <dt>耗时</dt><dd>解析 ${fmtSeconds(s.parseMs + s.geometryMs)} · 打开共 ${fmtSeconds(model.loadMs)}</dd>
        <dt>后台</dt><dd id="bg-status">${this.background || '—'}</dd>
      </dl>
      ${notices.map((n) => `<div class="notice">${n}</div>`).join('')}
      ${warnings ? `<details class="warnings"><summary>文件提示（${r.warnings.length}）</summary><ul>${warnings}</ul></details>` : ''}`;
  }

  showSelection(model: Model | null, node: NodeInfo | null): void {
    this.selection = node;
    if (!model || !node) {
      this.el.selection.innerHTML = '<p class="muted">在模型或场景树中单击选择。</p>';
      return;
    }
    const counts = model.countsOf(node);
    const box = model.boxOf(node, false);
    const path: string[] = [];
    for (let p = node.parent; p; p = p.parent) path.unshift(p.label);
    const mm = model.mm;
    this.el.selection.innerHTML = `
      <div class="title">${esc(node.label)}</div>
      ${path.length ? `<div class="path">${path.map(esc).join(' › ')}</div>` : ''}
      <dl>
        <dt>类型</dt><dd>${kindLabel(node.kind)}</dd>
        ${counts.meshes ? `<dt>网格</dt><dd>${fmtInt(counts.meshes)} 个</dd><dt>顶点</dt><dd>${fmtInt(counts.vertices)}</dd><dt>三角面</dt><dd>${fmtInt(counts.triangles)}</dd>` : ''}
        ${box.isEmpty() ? '' : `<dt>尺寸</dt><dd>${sizeText(model, box)}</dd>`}
        ${counts.meshes ? `<dt>表面积</dt><dd>${formatArea(counts.area * mm * mm)}</dd>` : ''}
      </dl>
      ${
        node === model.tree
          ? ''
          : `<div class="actions">
        <button class="btn" data-sel="focus" title="Z">缩放至</button>
        <button class="btn" data-sel="hide" title="H">${node.visible ? '隐藏' : '显示'}</button>
        <button class="btn" data-sel="isolate" title="I">仅显示此项</button>
      </div>`
      }`;
  }

  refreshSelection(): void {
    this.showSelection(this.model, this.selection);
  }
}
