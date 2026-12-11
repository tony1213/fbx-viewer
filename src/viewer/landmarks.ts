import * as THREE from 'three';
import type { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { esc } from '../ui/dom';
import { disposeMarks, makeLabel } from './marks';
import type { Model } from './model';
import { closestOnSurface, isOccluded, pick, type PickHit } from './picking';
import type { Viewer } from './viewer';

export interface Landmark {
  id: number;
  name: string;
  /** model (root) space: the file's coordinates, in file units */
  point: THREE.Vector3;
  normal: THREE.Vector3;
  marker: CSS2DObject;
}

/** What is saved, exported and imported. */
interface StoredPoint {
  name: string;
  x: number;
  y: number;
  z: number;
  nx?: number;
  ny?: number;
  nz?: number;
}

const STORE_PREFIX = 'fbx-viewer:landmarks:';
const MAX_STORED_FILES = 50;

/** 左眼角 → 右眼角, eye_L → eye_R; null when the name has no side. */
function mirroredName(name: string): string | null {
  const swapped = name
    .replace(/左|右/g, (s) => (s === '左' ? '右' : '左'))
    .replace(/(^|[^A-Za-z])([LR])(?=$|[^A-Za-z])/g, (_m, pre: string, side: string) => pre + (side === 'L' ? 'R' : 'L'))
    .replace(/\b(left|right)\b/gi, (s) => {
      const out = s.toLowerCase() === 'left' ? 'right' : 'left';
      return s[0] === s[0].toUpperCase() ? out[0].toUpperCase() + out.slice(1) : out;
    });
  return swapped === name ? null : swapped;
}

/**
 * Named points on the surface. They are DOM markers (dragging one never redraws the model), dimmed when the model
 * hides them, kept per file in localStorage, and exported with file and millimetre coordinates.
 */
export class LandmarkTool {
  readonly items: Landmark[] = [];
  selectedId = -1;
  onChange: () => void = () => {};

  private readonly group = new THREE.Group();
  private nextId = 1;
  private readonly key: string;
  private occlusionTimer = 0;

  constructor(
    private readonly viewer: Viewer,
    private readonly model: Model,
    /** the kept side of the section, if one is on */
    private readonly clip: () => THREE.Plane | null,
  ) {
    this.key = `${STORE_PREFIX}${model.fileName}|${model.fileSize}`;
    this.group.name = 'landmarks';
    model.root.add(this.group);
    viewer.afterRender.add(this.scheduleOcclusion);
    this.restore();
  }

  add(hit: PickHit, name?: string): Landmark {
    const toRoot = this.model.root.matrixWorld.clone().invert();
    const l = this.create(name ?? this.freeName(), hit.point.clone().applyMatrix4(toRoot), hit.normal.clone().transformDirection(toRoot));
    this.selectedId = l.id;
    this.changed();
    return l;
  }

  rename(id: number, name: string): void {
    const l = this.byId(id);
    if (!l) return;
    l.name = name.trim() || l.name;
    this.writeMarker(l);
    this.changed();
  }

  remove(id: number): void {
    const i = this.items.findIndex((l) => l.id === id);
    if (i < 0) return;
    disposeMarks(this.items[i].marker);
    this.items.splice(i, 1);
    if (this.selectedId === id) this.selectedId = -1;
    this.changed();
  }

  clear(): void {
    for (const l of this.items) disposeMarks(l.marker);
    this.items.length = 0;
    this.selectedId = -1;
    this.changed();
  }

  select(id: number): void {
    this.selectedId = id;
    for (const l of this.items) l.marker.element.classList.toggle('selected', l.id === id);
    this.onChange();
  }

  byId(id: number): Landmark | undefined {
    return this.items.find((l) => l.id === id);
  }

  /** world position (for focusing the view on it) */
  worldPoint(l: Landmark): THREE.Vector3 {
    return l.point.clone().applyMatrix4(this.model.root.matrixWorld);
  }

  /**
   * Mirrors the points (all, or the selected one) across the model's X = 0 plane and snaps the copies onto the
   * surface. Points on the plane, and those whose mirror image already has a point, are skipped. Returns how many were added.
   */
  mirror(onlySelected: boolean): number {
    const size = this.model.boxOf(this.model.tree, false).getSize(new THREE.Vector3()).length() || 1;
    const near = size * 0.004;
    const sources = onlySelected ? this.items.filter((l) => l.id === this.selectedId) : [...this.items];
    let added = 0;
    for (const l of sources) {
      if (Math.abs(l.point.x) < near) continue;
      const target = new THREE.Vector3(-l.point.x, l.point.y, l.point.z);
      if (this.items.some((o) => o.point.distanceTo(target) < near * 2)) continue;
      const hit = closestOnSurface(this.model, target.clone().applyMatrix4(this.model.root.matrixWorld));
      const toRoot = this.model.root.matrixWorld.clone().invert();
      const point = hit ? hit.point.applyMatrix4(toRoot) : target;
      const normal = hit ? hit.normal.transformDirection(toRoot) : new THREE.Vector3(-l.normal.x, l.normal.y, l.normal.z);
      this.create(mirroredName(l.name) ?? `${l.name}（对称）`, point, normal);
      added++;
    }
    if (added) this.changed();
    return added;
  }

  /** Lets the marker be dragged over the surface. */
  private bindDrag(l: Landmark): void {
    const el = l.marker.element;
    const dot = el.querySelector<HTMLElement>('.landmark-dot')!;
    let dragging = false;
    let moved = false;
    dot.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();
      dot.setPointerCapture(e.pointerId);
      dragging = true;
      moved = false;
      this.select(l.id);
    });
    dot.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const hit = pick(this.viewer, this.model, e.clientX, e.clientY, this.clip());
      if (!hit) return;
      moved = true;
      const toRoot = this.model.root.matrixWorld.clone().invert();
      l.point.copy(hit.point.applyMatrix4(toRoot));
      l.normal.copy(hit.normal.transformDirection(toRoot));
      l.marker.position.copy(l.point);
      el.classList.remove('occluded');
      this.viewer.renderLabels();
    });
    const end = () => {
      if (!dragging) return;
      dragging = false;
      if (moved) this.changed();
    };
    dot.addEventListener('pointerup', end);
    dot.addEventListener('pointercancel', end);
  }

  // ---------------------------------------------------------------------------
  // files
  // ---------------------------------------------------------------------------

  toJSON(): string {
    const mm = this.model.mm;
    const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
    return JSON.stringify(
      {
        file: this.model.fileName,
        unit: this.model.unit.unit,
        mmPerUnit: mm,
        note: 'x/y/z：文件坐标（文件单位）；x_mm/y_mm/z_mm：换算为毫米；nx/ny/nz：表面法线',
        points: this.items.map((l) => ({
          name: l.name,
          x: r6(l.point.x),
          y: r6(l.point.y),
          z: r6(l.point.z),
          x_mm: r6(l.point.x * mm),
          y_mm: r6(l.point.y * mm),
          z_mm: r6(l.point.z * mm),
          nx: r6(l.normal.x),
          ny: r6(l.normal.y),
          nz: r6(l.normal.z),
        })),
      },
      null,
      2,
    );
  }

  /** CSV with a BOM so that Excel reads the Chinese names right. */
  toCSV(): string {
    const mm = this.model.mm;
    const q = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
    const n = (v: number) => String(Math.round(v * 1e4) / 1e4);
    const rows = this.items.map((l) => [q(l.name), n(l.point.x * mm), n(l.point.y * mm), n(l.point.z * mm), n(l.point.x), n(l.point.y), n(l.point.z)].join(','));
    return `﻿name,x_mm,y_mm,z_mm,x,y,z\n${rows.join('\n')}\n`;
  }

  /** Adds the points of an exported JSON file; returns how many. */
  importJSON(text: string): number {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('不是有效的 JSON 文件');
    }
    const obj = data as { points?: unknown; mmPerUnit?: unknown };
    const list = Array.isArray(data) ? data : Array.isArray(obj.points) ? obj.points : null;
    if (!list) throw new Error('JSON 里没有找到标注点（需要 points 数组）');
    const mm = this.model.mm;
    let added = 0;
    for (const raw of list as Record<string, unknown>[]) {
      const num = (k: string) => (typeof raw[k] === 'number' && Number.isFinite(raw[k]) ? (raw[k] as number) : null);
      let [x, y, z] = [num('x'), num('y'), num('z')];
      if (x === null || y === null || z === null) {
        const [xm, ym, zm] = [num('x_mm'), num('y_mm'), num('z_mm')];
        if (xm === null || ym === null || zm === null) continue;
        [x, y, z] = [xm / mm, ym / mm, zm / mm];
      }
      const [nx, ny, nz] = [num('nx') ?? 0, num('ny') ?? 0, num('nz') ?? 1];
      const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : this.freeName();
      this.create(name, new THREE.Vector3(x, y, z), new THREE.Vector3(nx, ny, nz).normalize());
      added++;
    }
    if (added) this.changed();
    return added;
  }

  dispose(): void {
    window.clearTimeout(this.occlusionTimer);
    this.viewer.afterRender.delete(this.scheduleOcclusion);
    disposeMarks(this.group);
  }

  // ---------------------------------------------------------------------------

  private create(name: string, point: THREE.Vector3, normal: THREE.Vector3): Landmark {
    const marker = makeLabel('landmark');
    marker.element.innerHTML = '<span class="landmark-dot"></span><span class="landmark-label"></span>';
    marker.position.copy(point);
    this.group.add(marker);
    const l: Landmark = { id: this.nextId++, name, point, normal, marker };
    this.items.push(l);
    this.writeMarker(l);
    this.bindDrag(l);
    return l;
  }

  private writeMarker(l: Landmark): void {
    l.marker.element.querySelector('.landmark-label')!.innerHTML = esc(l.name);
    l.marker.element.title = l.name;
    l.marker.element.classList.toggle('selected', l.id === this.selectedId);
  }

  private freeName(): string {
    const used = new Set(this.items.map((l) => l.name));
    for (let i = this.items.length + 1; ; i++) if (!used.has(`点 ${i}`)) return `点 ${i}`;
  }

  private changed(): void {
    for (const l of this.items) l.marker.element.classList.toggle('selected', l.id === this.selectedId);
    this.save();
    this.viewer.requestRender();
    this.onChange();
  }

  private save(): void {
    try {
      if (!this.items.length) {
        localStorage.removeItem(this.key);
        return;
      }
      const points: StoredPoint[] = this.items.map((l) => ({ name: l.name, x: l.point.x, y: l.point.y, z: l.point.z, nx: l.normal.x, ny: l.normal.y, nz: l.normal.z }));
      localStorage.setItem(this.key, JSON.stringify({ saved: Date.now(), points }));
      // keep the most recent files only
      const keys: [string, number][] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k?.startsWith(STORE_PREFIX)) continue;
        try {
          keys.push([k, (JSON.parse(localStorage.getItem(k) ?? '{}') as { saved?: number }).saved ?? 0]);
        } catch {
          keys.push([k, 0]);
        }
      }
      keys.sort((a, b) => b[1] - a[1]);
      for (const [k] of keys.slice(MAX_STORED_FILES)) localStorage.removeItem(k);
    } catch {
      /* storage full or disabled: the points stay for this session */
    }
  }

  private restore(): void {
    try {
      const raw = localStorage.getItem(this.key);
      if (!raw) return;
      const { points } = JSON.parse(raw) as { points: StoredPoint[] };
      for (const p of points) this.create(p.name, new THREE.Vector3(p.x, p.y, p.z), new THREE.Vector3(p.nx ?? 0, p.ny ?? 0, p.nz ?? 1));
    } catch {
      /* unreadable: start empty */
    }
  }

  /** Markers behind the model are dimmed, checked once the view rests (a ray per point). */
  private readonly scheduleOcclusion = () => {
    window.clearTimeout(this.occlusionTimer);
    if (!this.items.length) return;
    this.occlusionTimer = window.setTimeout(() => {
      if (this.viewer.moving) return;
      if (!this.model.pickable().length) return;
      const clip = this.clip();
      const w = this.model.root.matrixWorld;
      for (const l of this.items) {
        const p = l.point.clone().applyMatrix4(w);
        const hiddenByCut = !!clip && clip.distanceToPoint(p) < 0;
        l.marker.element.classList.toggle('occluded', hiddenByCut || isOccluded(this.viewer, this.model, p, clip));
      }
    }, 60);
  };
}
