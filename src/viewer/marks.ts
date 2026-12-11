import * as THREE from 'three';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';

/** Lines, dots and labels of the measuring tools: drawn over the model (no depth test), never picked. */

export const COLOR_DISTANCE = 0xff6b00;
export const COLOR_SURFACE = 0x0091ea;
export const COLOR_BOX = 0x5b6474;
export const COLOR_SECTION = 0xd6336c;

let dotTexture: THREE.Texture | null = null;

function getDotTexture(): THREE.Texture {
  if (dotTexture) return dotTexture;
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = 'rgba(0,0,0,0.65)';
  ctx.beginPath();
  ctx.arc(32, 32, 30, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(32, 32, 21, 0, Math.PI * 2);
  ctx.fill();
  dotTexture = new THREE.CanvasTexture(c);
  dotTexture.colorSpace = THREE.SRGBColorSpace;
  return dotTexture;
}

const noRaycast = () => {};

export function makePoints(color: number, size = 11): THREE.Points {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3), 3));
  const m = new THREE.PointsMaterial({ color, size, sizeAttenuation: false, map: getDotTexture(), transparent: true, alphaTest: 0.2, depthTest: false });
  const p = new THREE.Points(g, m);
  p.renderOrder = 31;
  p.frustumCulled = false;
  p.raycast = noRaycast;
  return p;
}

export function setPoints(p: THREE.Points, pts: THREE.Vector3[]): void {
  const arr = new Float32Array(pts.length * 3);
  pts.forEach((v, i) => v.toArray(arr, i * 3));
  p.geometry.setAttribute('position', new THREE.BufferAttribute(arr, 3));
  p.geometry.computeBoundingSphere();
}

export function makeLine(color: number, opts: { opacity?: number; segments?: boolean } = {}): THREE.Line {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
  const m = new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true, opacity: opts.opacity ?? 1 });
  const line = opts.segments ? new THREE.LineSegments(g, m) : new THREE.Line(g, m);
  line.renderOrder = 30;
  line.frustumCulled = false;
  line.raycast = noRaycast;
  return line;
}

export function setLine(line: THREE.Line, pts: THREE.Vector3[] | Float32Array): void {
  const arr = pts instanceof Float32Array ? pts : new Float32Array(pts.length * 3);
  if (!(pts instanceof Float32Array)) pts.forEach((v, i) => v.toArray(arr, i * 3));
  line.geometry.setAttribute('position', new THREE.BufferAttribute(arr, 3));
  line.geometry.computeBoundingSphere();
}

/** A DOM label that follows a point of the scene (drawn by the viewer's CSS2D layer). */
export function makeLabel(className: string): CSS2DObject {
  const el = document.createElement('div');
  el.className = className;
  const label = new CSS2DObject(el);
  label.center.set(0.5, 0.5);
  return label;
}

/** Frees the GPU data and DOM labels below `root` and detaches it. */
export function disposeMarks(root: THREE.Object3D): void {
  const labels: CSS2DObject[] = [];
  root.traverse((o) => {
    if (o instanceof CSS2DObject) labels.push(o);
    if (o instanceof THREE.Line || o instanceof THREE.Points || o instanceof THREE.Mesh) {
      o.geometry.dispose();
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) m.dispose();
    }
  });
  // CSS2DObject takes its element out of the page only when it is removed itself, not with an ancestor
  for (const l of labels) {
    l.removeFromParent();
    l.element.remove();
  }
  root.removeFromParent();
}
