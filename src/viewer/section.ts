import * as THREE from 'three';
import type { MeshBVH } from 'three-mesh-bvh';
import { slice, sliceMetrics } from '../core/analysis/slice';
import { COLOR_SECTION } from './marks';
import type { Model } from './model';
import type { Viewer } from './viewer';

export type Axis = 'x' | 'y' | 'z';
export const AXIS_INDEX: Record<Axis, 0 | 1 | 2> = { x: 0, y: 1, z: 2 };
export const AXIS_LABEL = ['X', 'Y', 'Z'];

export interface SectionStats {
  /** total length of the cut lines (world units) */
  perimeter: number;
  /** cut area: the material's cross-section for closed meshes (world units²) */
  area: number;
  /** every cut line is a closed loop (else the mesh has holes there and the area is only approximate) */
  closed: boolean;
  loops: number;
  /** size of the cut along the two other axes (world units), in axis order */
  extent: [number, number];
  /** the axes of `extent` (0 = X …) */
  extentAxes: [number, number];
  ms: number;
}

/**
 * One axis-aligned cutting plane. The model is clipped (the inside walls it reveals are tinted by the back-face
 * uniforms) and the exact cut lines of the full-resolution meshes are drawn, with their length and enclosed area.
 */
export class SectionTool {
  enabled = false;
  axis: Axis = 'x';
  flipped = false;
  showPlane = true;
  value = 0;
  min = 0;
  max = 1;
  /** kept side: distanceToPoint ≥ 0 */
  readonly plane = new THREE.Plane();
  stats: SectionStats | null = null;
  /** a shown mesh has no BVH yet: its cut follows once picking is ready */
  waiting = false;
  /** the cut lines were recomputed */
  onStats: () => void = () => {};

  private readonly frame: THREE.LineLoop;
  private readonly fill: THREE.Mesh;
  /** cut lines where they are in view, and faintly where the model hides them */
  private readonly contour: THREE.LineSegments;
  private readonly ghost: THREE.LineSegments;
  private dirty = false;
  /** floats the cut-line buffer holds; it is filled in place (a new buffer per slider step would leak GPU memory) */
  private capacity = 0;

  constructor(
    private readonly viewer: Viewer,
    private readonly model: Model,
  ) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(12), 3));
    this.frame = new THREE.LineLoop(g, new THREE.LineBasicMaterial({ color: 0x2f6fec, transparent: true, opacity: 0.7, depthTest: false }));
    this.frame.renderOrder = 20;
    const fg = new THREE.BufferGeometry();
    fg.setAttribute('position', g.getAttribute('position'));
    fg.setIndex([0, 1, 2, 0, 2, 3]);
    this.fill = new THREE.Mesh(fg, new THREE.MeshBasicMaterial({ color: 0x2f6fec, transparent: true, opacity: 0.05, depthWrite: false, side: THREE.DoubleSide }));
    const cg = new THREE.BufferGeometry();
    this.contour = new THREE.LineSegments(cg, new THREE.LineBasicMaterial({ color: COLOR_SECTION }));
    this.contour.renderOrder = 22;
    this.ghost = new THREE.LineSegments(cg, new THREE.LineBasicMaterial({ color: COLOR_SECTION, transparent: true, opacity: 0.3, depthTest: false }));
    this.ghost.renderOrder = 21;
    for (const o of [this.frame, this.fill, this.contour, this.ghost]) {
      o.frustumCulled = false;
      o.raycast = () => {};
      o.visible = false;
    }
    viewer.overlay.add(this.frame, this.fill, this.contour, this.ghost);
    viewer.beforeRender.add(this.sync);
  }

  setEnabled(on: boolean): void {
    if (on === this.enabled) return;
    this.enabled = on;
    if (on) {
      this.updateRange();
      this.value = (this.min + this.max) / 2;
      this.updatePlane();
      this.model.materials.setClipping([this.plane]);
    } else {
      this.model.materials.setClipping(null);
      this.stats = null;
    }
    this.update();
  }

  setAxis(axis: Axis): void {
    this.axis = axis;
    this.updateRange();
    this.value = (this.min + this.max) / 2;
    this.update();
  }

  /** `dragging`: the slider moves; big models show their light proxy meanwhile */
  setValue(v: number, dragging = false): void {
    this.value = THREE.MathUtils.clamp(v, this.min, this.max);
    if (dragging) this.viewer.markMoving();
    this.update();
  }

  setFlipped(f: boolean): void {
    this.flipped = f;
    this.update();
  }

  setShowPlane(show: boolean): void {
    this.showPlane = show;
    this.updateFrame();
    this.viewer.requestRender();
  }

  /** Shown meshes, their BVHs or the model's placement changed. */
  invalidate(): void {
    if (!this.enabled) return;
    this.updateRange();
    this.value = THREE.MathUtils.clamp(this.value, this.min, this.max);
    this.update();
  }

  dispose(): void {
    this.viewer.beforeRender.delete(this.sync);
    if (this.enabled) this.model.materials.setClipping(null);
    for (const o of [this.frame, this.fill, this.contour, this.ghost]) {
      o.removeFromParent();
      o.geometry.dispose();
      (o.material as THREE.Material).dispose();
    }
  }

  private update(): void {
    this.updatePlane();
    this.updateFrame();
    this.dirty = true;
    this.viewer.requestRender();
  }

  /** the cut is recomputed right before the frame that shows it, so lines and clipping always agree */
  private readonly sync = () => {
    if (!this.dirty) return;
    this.dirty = false;
    this.computeContour();
  };

  private box(): THREE.Box3 {
    const box = this.model.boxOf(this.model.tree, true);
    return box.isEmpty() ? this.model.boxOf(this.model.tree, false) : box;
  }

  private updateRange(): void {
    const box = this.box();
    const i = AXIS_INDEX[this.axis];
    const lo = box.min.getComponent(i);
    const hi = box.max.getComponent(i);
    const pad = (hi - lo) * 0.01 + 1e-6;
    this.min = lo - pad;
    this.max = hi + pad;
  }

  /** keeps the side with axis ≤ value (≥ when flipped) */
  private updatePlane(): void {
    const n = new THREE.Vector3().setComponent(AXIS_INDEX[this.axis], 1);
    if (this.flipped) this.plane.set(n, -this.value);
    else this.plane.set(n.negate(), this.value);
  }

  private updateFrame(): void {
    const visible = this.enabled && this.showPlane;
    this.frame.visible = this.fill.visible = visible;
    if (!visible) return;
    const box = this.box();
    const i = AXIS_INDEX[this.axis];
    const [j, k] = [0, 1, 2].filter((x) => x !== i);
    const size = box.getSize(new THREE.Vector3());
    const mj = size.getComponent(j) * 0.04;
    const mk = size.getComponent(k) * 0.04;
    const corners = [
      [box.min.getComponent(j) - mj, box.min.getComponent(k) - mk],
      [box.max.getComponent(j) + mj, box.min.getComponent(k) - mk],
      [box.max.getComponent(j) + mj, box.max.getComponent(k) + mk],
      [box.min.getComponent(j) - mj, box.max.getComponent(k) + mk],
    ];
    const attr = this.frame.geometry.getAttribute('position') as THREE.BufferAttribute;
    const v = new THREE.Vector3();
    corners.forEach(([a, b], idx) => {
      v.setComponent(i, this.value);
      v.setComponent(j, a);
      v.setComponent(k, b);
      attr.setXYZ(idx, v.x, v.y, v.z);
    });
    attr.needsUpdate = true;
  }

  private writeLines(parts: Float32Array[], total: number): void {
    let g = this.contour.geometry;
    if (total > this.capacity) {
      g.dispose();
      this.capacity = Math.ceil((total * 1.5) / 6) * 6;
      g = new THREE.BufferGeometry();
      const attr = new THREE.BufferAttribute(new Float32Array(this.capacity), 3);
      attr.setUsage(THREE.DynamicDrawUsage);
      g.setAttribute('position', attr);
      this.contour.geometry = this.ghost.geometry = g;
    }
    if (!total) return;
    const attr = g.getAttribute('position') as THREE.BufferAttribute;
    const arr = attr.array as Float32Array;
    let at = 0;
    for (const p of parts) {
      arr.set(p, at);
      at += p.length;
    }
    attr.clearUpdateRanges();
    attr.addUpdateRange(0, total);
    attr.needsUpdate = true;
    g.setDrawRange(0, total / 3);
  }

  private computeContour(): void {
    const t0 = performance.now();
    const recs = this.enabled ? this.model.recordsUnder(this.model.tree, true) : [];
    this.waiting = recs.some((r) => !r.entry.geometry.boundsTree);
    const parts: Float32Array[] = [];
    let total = 0;
    let perimeter = 0;
    let area = 0;
    let loops = 0;
    let closed = true;
    const bounds = new THREE.Box3();
    const toLocal = new THREE.Matrix4();
    const v = new THREE.Vector3();
    for (const rec of recs) {
      const bvh = rec.entry.geometry.boundsTree as MeshBVH | undefined;
      if (!bvh) continue;
      rec.mesh.updateWorldMatrix(true, false);
      const m = rec.mesh.matrixWorld;
      const local = this.plane.clone().applyMatrix4(toLocal.copy(m).invert());
      const s = slice(bvh, rec.entry.data.position, rec.entry.data.index, local, rec.entry.data.weld);
      if (!s.segments.length) continue;
      for (let p = 0; p < s.points.length; p += 3) {
        v.set(s.points[p], s.points[p + 1], s.points[p + 2]).applyMatrix4(m);
        s.points[p] = v.x;
        s.points[p + 1] = v.y;
        s.points[p + 2] = v.z;
        bounds.expandByPoint(v);
      }
      const r = sliceMetrics(s, this.plane.normal);
      perimeter += r.perimeter;
      area += r.area;
      loops += r.loops;
      closed &&= r.closed;
      const arr = new Float32Array(s.segments.length * 3);
      for (let q = 0; q < s.segments.length; q++) {
        const p = s.segments[q] * 3;
        arr[q * 3] = s.points[p];
        arr[q * 3 + 1] = s.points[p + 1];
        arr[q * 3 + 2] = s.points[p + 2];
      }
      parts.push(arr);
      total += arr.length;
    }
    this.writeLines(parts, total);
    this.contour.visible = this.ghost.visible = total > 0;
    const i = AXIS_INDEX[this.axis];
    const [j, k] = [0, 1, 2].filter((x) => x !== i);
    this.stats = total
      ? {
          perimeter,
          area,
          closed,
          loops,
          extent: [bounds.max.getComponent(j) - bounds.min.getComponent(j), bounds.max.getComponent(k) - bounds.min.getComponent(k)],
          extentAxes: [j, k],
          ms: performance.now() - t0,
        }
      : null;
    this.onStats();
  }
}
