import * as THREE from 'three';
import type { MeshBVH } from 'three-mesh-bvh';
import type { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { slice, smoothNormal, tapePath, tapePlane, triangleNormal } from '../core/analysis/slice';
import { formatLength } from '../core/units';
import { esc } from '../ui/dom';
import { COLOR_BOX, COLOR_DISTANCE, COLOR_SURFACE, disposeMarks, makeLabel, makeLine, makePoints, setLine, setPoints } from './marks';
import type { Model } from './model';
import type { PickHit } from './picking';
import { AXIS_LABEL } from './section';
import type { Viewer } from './viewer';

export type MeasureMode = 'distance' | 'surface';

export interface Measurement {
  id: number;
  kind: MeasureMode;
  /** end points and, along the surface, the path between them: model (root) space */
  a: THREE.Vector3;
  b: THREE.Vector3;
  path: THREE.Vector3[] | null;
  /** i where path[i - 1] → path[i] spans an opening of the surface */
  bridgeSteps: number[];
  /** why a surface measurement has no path, or how it crossed openings */
  note: string;
  group: THREE.Group;
  label: CSS2DObject;
}

export interface MeasureValues {
  /** world units */
  straight: number;
  delta: THREE.Vector3;
  surface: number | null;
}

/** Average edge length of a mesh, from its area per triangle (equilateral triangles). */
const edgeLength = (area: number, triangles: number) => Math.sqrt((4 * area) / Math.max(1, triangles) / Math.sqrt(3));

/**
 * Point-to-point measurements: straight, or along the surface like a tape measure laid on the skin (the surface cut by
 * the plane through both points that stands upright on the surface there). Also the bounding box dimensions.
 */
export class MeasureTool {
  mode: MeasureMode = 'distance';
  readonly items: Measurement[] = [];
  /** first point of the measurement being taken */
  pending: PickHit | null = null;
  showBox = false;
  onChange: () => void = () => {};

  private readonly group = new THREE.Group();
  private readonly boxGroup = new THREE.Group();
  private nextId = 1;

  constructor(
    private readonly viewer: Viewer,
    private readonly model: Model,
  ) {
    this.group.name = 'measurements';
    // measurements stay on the model when it is moved
    model.root.add(this.group);
    this.boxGroup.name = 'bounding box';
    viewer.overlay.add(this.boxGroup);
  }

  setMode(mode: MeasureMode): void {
    this.mode = mode;
    this.onChange();
  }

  /** Takes a point; the second one completes a measurement. Returns a note to show when something went wrong. */
  click(hit: PickHit): string | null {
    const a = this.pending;
    if (!a) {
      this.pending = hit;
      this.onChange();
      return null;
    }
    this.pending = null;
    if (a.point.distanceToSquared(hit.point) < 1e-18) {
      this.onChange();
      return '两点重合，请重新选择';
    }
    const m = this.add(a, hit, this.mode);
    this.onChange();
    // spanned openings are only noted in the list; a missing surface path is worth a message
    return m.kind === 'surface' && !m.path ? m.note : null;
  }

  cancel(): boolean {
    if (!this.pending) return false;
    this.pending = null;
    this.onChange();
    return true;
  }

  /** The straight distance from the pending point to `point` (world units), for the live preview. */
  previewDistance(point: THREE.Vector3): number | null {
    return this.pending ? this.pending.point.distanceTo(point) : null;
  }

  values(m: Measurement): MeasureValues {
    const w = this.model.root.matrixWorld;
    const a = m.a.clone().applyMatrix4(w);
    const b = m.b.clone().applyMatrix4(w);
    let surface: number | null = null;
    if (m.path) {
      surface = 0;
      let prev = m.path[0].clone().applyMatrix4(w);
      for (let i = 1; i < m.path.length; i++) {
        const p = m.path[i].clone().applyMatrix4(w);
        surface += p.distanceTo(prev);
        prev = p;
      }
    }
    return { straight: a.distanceTo(b), delta: b.clone().sub(a), surface };
  }

  remove(id: number): void {
    const i = this.items.findIndex((m) => m.id === id);
    if (i < 0) return;
    disposeMarks(this.items[i].group);
    this.items.splice(i, 1);
    this.viewer.requestRender();
    this.onChange();
  }

  clear(): void {
    for (const m of this.items) disposeMarks(m.group);
    this.items.length = 0;
    this.pending = null;
    this.viewer.requestRender();
    this.onChange();
  }

  setShowBox(on: boolean): void {
    this.showBox = on;
    this.updateBox();
    this.viewer.requestRender();
    this.onChange();
  }

  /** Units, visibility or placement changed: rewrite the labels and the box. */
  refresh(): void {
    for (const m of this.items) this.writeLabel(m);
    this.updateBox();
    this.viewer.requestRender();
  }

  dispose(): void {
    disposeMarks(this.group);
    disposeMarks(this.boxGroup);
  }

  // ---------------------------------------------------------------------------

  private add(a: PickHit, b: PickHit, kind: MeasureMode): Measurement {
    const toRoot = this.model.root.matrixWorld.clone().invert();
    let path: THREE.Vector3[] | null = null;
    let bridgeSteps: number[] = [];
    let note = '';
    if (kind === 'surface') {
      const r = this.surfacePath(a, b);
      if (typeof r === 'string') note = r;
      else {
        path = r.path.map((p) => p.applyMatrix4(toRoot));
        bridgeSteps = r.bridgeSteps;
        if (bridgeSteps.length) {
          const span = bridgeSteps.reduce((sum, i) => sum + r.path[i].distanceTo(r.path[i - 1]), 0);
          note = `路径跨过 ${bridgeSteps.length} 处开口（共 ${formatLength(span * this.model.mm)}），按直线计入`;
        }
      }
    }
    const group = new THREE.Group();
    const color = kind === 'surface' ? COLOR_SURFACE : COLOR_DISTANCE;
    const pa = a.point.clone().applyMatrix4(toRoot);
    const pb = b.point.clone().applyMatrix4(toRoot);
    if (path) {
      const line = makeLine(color);
      setLine(line, path);
      // the straight line for comparison
      const chord = makeLine(color, { opacity: 0.35 });
      setLine(chord, [pa, pb]);
      group.add(chord, line);
    } else {
      const line = makeLine(color);
      setLine(line, [pa, pb]);
      group.add(line);
    }
    const dots = makePoints(color);
    setPoints(dots, [pa, pb]);
    const label = makeLabel(`measure-label${kind === 'surface' ? ' surface' : ''}`);
    // above the line, so that short measurements stay visible
    label.center.set(0.5, 1.25);
    label.position.copy(path ? midpointOf(path) : pa.clone().lerp(pb, 0.5));
    group.add(dots, label);
    this.group.add(group);
    const m: Measurement = { id: this.nextId++, kind, a: pa, b: pb, path, bridgeSteps, note, group, label };
    this.items.push(m);
    this.writeLabel(m);
    this.viewer.requestRender();
    return m;
  }

  /** The surface path from a to b in world space, or why there is none. */
  private surfacePath(a: PickHit, b: PickHit): { path: THREE.Vector3[]; bridgeSteps: number[] } | string {
    if (a.cap || b.cap) return '点在剖切面上，只测了直线距离';
    if (a.rec !== b.rec) return '两点不在同一个网格上，只测了直线距离';
    const rec = a.rec;
    const bvh = rec.entry.geometry.boundsTree as MeshBVH | undefined;
    if (!bvh) return '拾取加速尚未就绪，只测了直线距离';
    const { position, index, weld, area, stats } = rec.entry.data;
    const world = rec.mesh.matrixWorld;
    const toLocal = world.clone().invert();
    const la = a.point.clone().applyMatrix4(toLocal);
    const lb = b.point.clone().applyMatrix4(toLocal);
    // normals averaged over a patch around each point: pores and wrinkles must not tilt the tape
    const edge = edgeLength(area, stats.triangles);
    const radius = Math.max(la.distanceTo(lb) * 0.04, edge * 4);
    const normalAt = (p: THREE.Vector3, t: number) => {
      const ref = triangleNormal(position, index, t);
      const n = smoothNormal(bvh, position, index, p, radius, ref);
      return n.lengthSq() > 0 ? n : ref;
    };
    const plane = tapePlane(la, normalAt(la, a.triangle), lb, normalAt(lb, b.triangle));
    if (!plane) return '两点重合';
    const s = slice(bvh, position, index, plane, weld);
    // the picked side faces the viewer: that is outside the material
    const freeSide = a.normal.clone().transformDirection(toLocal);
    const r = tapePath(s, plane.normal, la, a.triangle, lb, b.triangle, freeSide, Math.max(la.distanceTo(lb) * 0.35, edge * 6));
    if (!r) return '两点之间沿表面找不到路径（开口太大或不相连），只测了直线距离';
    return { path: r.path.map((p) => p.applyMatrix4(world)), bridgeSteps: r.bridgeSteps };
  }

  private writeLabel(m: Measurement): void {
    const mm = this.model.mm;
    const v = this.values(m);
    const len = (x: number) => esc(formatLength(x * mm));
    let html: string;
    if (m.kind === 'surface' && v.surface !== null) html = `<div>沿表面 ${len(v.surface)}</div><div class="perp">直线 ${len(v.straight)}</div>`;
    else {
      const d = v.delta;
      html = `<div>${len(v.straight)}</div><div class="perp">ΔX ${fmtMm(d.x * mm)} · ΔY ${fmtMm(d.y * mm)} · ΔZ ${fmtMm(d.z * mm)} mm</div>`;
    }
    m.label.element.innerHTML = html;
  }

  private updateBox(): void {
    for (const c of [...this.boxGroup.children]) disposeMarks(c);
    if (!this.showBox) return;
    let box = this.model.boxOf(this.model.tree, true);
    if (box.isEmpty()) box = this.model.boxOf(this.model.tree, false);
    if (box.isEmpty()) return;
    const { min: lo, max: hi } = box;
    const c = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => new THREE.Vector3(i & 1 ? hi.x : lo.x, i & 2 ? hi.y : lo.y, i & 4 ? hi.z : lo.z));
    const edges = [0, 1, 2, 3, 4, 5, 6, 7, 0, 2, 1, 3, 4, 6, 5, 7, 0, 4, 1, 5, 2, 6, 3, 7];
    const lines = makeLine(COLOR_BOX, { segments: true, opacity: 0.75 });
    setLine(
      lines,
      edges.map((i) => c[i]),
    );
    this.boxGroup.add(lines);
    const mm = this.model.mm;
    const size = box.getSize(new THREE.Vector3());
    // one edge per axis: bottom front (X), front right (Y), bottom right (Z)
    const spots: [number, THREE.Vector3][] = [
      [0, new THREE.Vector3((lo.x + hi.x) / 2, lo.y, hi.z)],
      [1, new THREE.Vector3(hi.x, (lo.y + hi.y) / 2, hi.z)],
      [2, new THREE.Vector3(hi.x, lo.y, (lo.z + hi.z) / 2)],
    ];
    for (const [axis, at] of spots) {
      const label = makeLabel('measure-label box');
      label.element.textContent = `${AXIS_LABEL[axis]} ${formatLength(size.getComponent(axis) * mm)}`;
      label.position.copy(at);
      this.boxGroup.add(label);
    }
  }
}

const fmtMm = (v: number) => Math.abs(v).toFixed(2);

/** The point halfway along a polyline. */
function midpointOf(path: THREE.Vector3[]): THREE.Vector3 {
  let total = 0;
  for (let i = 1; i < path.length; i++) total += path[i].distanceTo(path[i - 1]);
  let left = total / 2;
  for (let i = 1; i < path.length; i++) {
    const d = path[i].distanceTo(path[i - 1]);
    if (d >= left && d > 0) return path[i - 1].clone().lerp(path[i], left / d);
    left -= d;
  }
  return path[path.length - 1].clone();
}
