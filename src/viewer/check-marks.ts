import * as THREE from 'three';
import type { GeometryEntry } from './model';

export type MarkKind = 'border' | 'nonManifold' | 'flipped';

export const MARK_COLORS: Record<MarkKind, string> = { border: '#e5484d', nonManifold: '#c026d3', flipped: '#f76b15' };

/**
 * The problem edges of a mesh check drawn over the meshes: lines, plus dots at their ends so that short edges still
 * show from afar. They share the mesh's vertex buffer.
 */
export class CheckMarks {
  private readonly objects: THREE.Object3D[] = [];
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly lineMats = new Map<MarkKind, THREE.LineBasicMaterial>();
  private readonly dotMats = new Map<MarkKind, THREE.PointsMaterial>();
  private visible = true;

  add(entry: GeometryEntry, kind: MarkKind, pairs: Uint32Array): void {
    if (!pairs.length) return;
    const src = entry.geometry;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', src.getAttribute('position'));
    g.setIndex(new THREE.BufferAttribute(pairs, 1));
    g.boundingBox = src.boundingBox;
    g.boundingSphere = src.boundingSphere;
    this.geometries.push(g);
    for (const rec of entry.records) {
      for (const o of [new THREE.LineSegments(g, this.lineMat(kind)), new THREE.Points(g, this.dotMat(kind))]) {
        o.position.copy(rec.mesh.position);
        o.renderOrder = 2;
        o.visible = this.visible;
        // never picked: raycasts go to the meshes only
        o.raycast = () => {};
        rec.node.group.add(o);
        this.objects.push(o);
      }
    }
  }

  setVisible(on: boolean): void {
    this.visible = on;
    for (const o of this.objects) o.visible = on;
  }

  get empty(): boolean {
    return !this.objects.length;
  }

  clear(): void {
    for (const o of this.objects) o.removeFromParent();
    this.objects.length = 0;
    for (const g of this.geometries) {
      // the vertex buffer belongs to the mesh: only the index goes
      g.deleteAttribute('position');
      g.dispose();
    }
    this.geometries.length = 0;
  }

  dispose(): void {
    this.clear();
    for (const m of [...this.lineMats.values(), ...this.dotMats.values()]) m.dispose();
  }

  private lineMat(kind: MarkKind): THREE.LineBasicMaterial {
    let m = this.lineMats.get(kind);
    if (!m) {
      m = new THREE.LineBasicMaterial({ color: MARK_COLORS[kind] });
      this.lineMats.set(kind, m);
    }
    return m;
  }

  private dotMat(kind: MarkKind): THREE.PointsMaterial {
    let m = this.dotMats.get(kind);
    if (!m) {
      m = new THREE.PointsMaterial({ color: MARK_COLORS[kind], size: 5, sizeAttenuation: false });
      this.dotMats.set(kind, m);
    }
    return m;
  }
}
