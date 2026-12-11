import { kindLabel, type Model, type NodeInfo } from '../viewer/model';
import { ICONS, esc, fmtInt } from './dom';

export interface TreeEvents {
  select(node: NodeInfo): void;
  focus(node: NodeInfo): void;
  toggleVisible(node: NodeInfo): void;
  context(node: NodeInfo, x: number, y: number): void;
}

const iconOf = (n: NodeInfo) =>
  n.kind === 'Scene' ? ICONS.file : n.meshes.length ? ICONS.mesh : n.kind === 'Camera' ? ICONS.camera : n.kind === 'Light' ? ICONS.light : /Limb|Root|Skeleton/.test(n.kind) ? ICONS.bone : ICONS.group;

/** Scene tree with visibility toggles, search and selection sync. */
export class SceneTree {
  private model: Model | null = null;
  private readonly rows = new Map<number, HTMLElement>();
  private readonly boxes = new Map<number, HTMLElement>();
  private readonly expanded = new Set<number>();
  private query = '';

  constructor(
    private readonly el: HTMLElement,
    private readonly events: TreeEvents,
  ) {
    el.addEventListener('click', (e) => {
      const row = (e.target as Element).closest<HTMLElement>('.tree-row');
      const node = row && this.nodeOf(row);
      if (!node) return;
      if ((e.target as Element).closest('.caret')) this.toggle(node);
      else if ((e.target as Element).closest('.eye')) this.events.toggleVisible(node);
      else this.events.select(node);
    });
    el.addEventListener('dblclick', (e) => {
      const row = (e.target as Element).closest<HTMLElement>('.tree-row');
      const node = row && this.nodeOf(row);
      if (node && !(e.target as Element).closest('.caret, .eye')) this.events.focus(node);
    });
    el.addEventListener('contextmenu', (e) => {
      const row = (e.target as Element).closest<HTMLElement>('.tree-row');
      const node = row && this.nodeOf(row);
      if (!node) return;
      e.preventDefault();
      this.events.select(node);
      this.events.context(node, e.clientX, e.clientY);
    });
  }

  private nodeOf(row: HTMLElement): NodeInfo | undefined {
    return this.model?.nodes[Number(row.dataset.id)];
  }

  setModel(model: Model | null): void {
    this.model = model;
    this.el.innerHTML = '';
    this.rows.clear();
    this.boxes.clear();
    this.expanded.clear();
    this.query = '';
    if (!model) return;
    // open the first levels so the top nodes are visible right away
    for (const n of model.nodes) if (n.depth < 1 || (n.depth < 3 && n.parent?.children.length === 1)) this.expanded.add(n.id);
    const frag = document.createDocumentFragment();
    this.buildRow(model.tree, frag);
    this.el.appendChild(frag);
    this.refresh();
  }

  private buildRow(node: NodeInfo, parent: DocumentFragment | HTMLElement): void {
    const model = this.model!;
    const row = document.createElement('div');
    row.className = 'tree-row';
    row.dataset.id = String(node.id);
    row.setAttribute('role', 'treeitem');
    row.style.paddingLeft = `${4 + node.depth * 14}px`;
    const hasChildren = node.children.length > 0;
    let badge = '';
    if (node.meshes.length) {
      const tris = node.meshes.reduce((s, r) => s + r.entry.data.stats.triangles, 0);
      badge = `<span class="badge" title="三角面数">${fmtTris(tris)}</span>`;
    } else if (hasChildren && model.meshCount(node)) {
      badge = `<span class="badge" title="包含的网格数">${model.meshCount(node)}</span>`;
    }
    row.title = `${node.name || node.label}（${kindLabel(node.kind)}）`;
    row.innerHTML =
      `<span class="caret${hasChildren ? '' : ' empty'}">${ICONS.caret}</span>` +
      `<button class="eye" title="显示 / 隐藏">${ICONS.eye}</button>` +
      iconOf(node) +
      `<span class="name">${esc(node.label)}</span>${badge}`;
    parent.appendChild(row);
    this.rows.set(node.id, row);
    if (hasChildren) {
      const box = document.createElement('div');
      box.className = 'tree-children';
      box.setAttribute('role', 'group');
      for (const c of node.children) this.buildRow(c, box);
      parent.appendChild(box);
      this.boxes.set(node.id, box);
    }
  }

  private toggle(node: NodeInfo): void {
    if (this.expanded.has(node.id)) this.expanded.delete(node.id);
    else this.expanded.add(node.id);
    this.applyExpansion();
  }

  expandAll(open: boolean): void {
    if (!this.model) return;
    this.expanded.clear();
    if (open) {
      for (const n of this.model.nodes) if (n.children.length) this.expanded.add(n.id);
    } else {
      this.expanded.add(this.model.tree.id);
    }
    this.applyExpansion();
  }

  private applyExpansion(): void {
    for (const [id, box] of this.boxes) {
      const open = this.expanded.has(id) || this.query !== '';
      box.classList.toggle('collapsed', !open);
      this.rows.get(id)!.classList.toggle('expanded', open);
    }
  }

  /** Update visibility and selection states. */
  refresh(): void {
    const model = this.model;
    if (!model) return;
    for (const node of model.nodes) {
      const row = this.rows.get(node.id)!;
      const shown = model.isShown(node);
      row.classList.toggle('selected', model.selected === node);
      row.classList.toggle('is-hidden', !node.visible);
      row.classList.toggle('ancestor-hidden', node.visible && !shown);
      const vis = node.visible ? '1' : '0';
      if (row.dataset.vis !== vis) {
        row.dataset.vis = vis;
        row.querySelector('.eye')!.innerHTML = node.visible ? ICONS.eye : ICONS.eyeOff;
      }
    }
    this.applyExpansion();
  }

  /** Expand the ancestors of `node` and scroll it into view. */
  reveal(node: NodeInfo): void {
    for (let n = node.parent; n; n = n.parent) this.expanded.add(n.id);
    this.applyExpansion();
    this.rows.get(node.id)?.scrollIntoView({ block: 'nearest' });
  }

  setFilter(query: string): void {
    const model = this.model;
    if (!model) return;
    this.query = query.trim().toLowerCase();
    const keep = new Set<number>();
    if (this.query) {
      for (const n of model.nodes) {
        if (n.label.toLowerCase().includes(this.query)) {
          for (let p: NodeInfo | null = n; p && !keep.has(p.id); p = p.parent) keep.add(p.id);
        }
      }
    }
    for (const n of model.nodes) {
      const row = this.rows.get(n.id)!;
      row.hidden = this.query !== '' && !keep.has(n.id);
      const nameEl = row.querySelector('.name')!;
      const idx = this.query ? n.label.toLowerCase().indexOf(this.query) : -1;
      nameEl.innerHTML =
        idx >= 0
          ? `${esc(n.label.slice(0, idx))}<mark>${esc(n.label.slice(idx, idx + this.query.length))}</mark>${esc(n.label.slice(idx + this.query.length))}`
          : esc(n.label);
    }
    this.applyExpansion();
  }
}

/** 11,694,199 → "1169 万"; small counts as they are. */
function fmtTris(n: number): string {
  if (n >= 1e8) return `${(n / 1e8).toFixed(1)} 亿`;
  if (n >= 1e4) return `${Math.round(n / 1e4)} 万`;
  return fmtInt(n);
}
