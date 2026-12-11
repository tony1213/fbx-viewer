import * as THREE from 'three';
import { acceleratedRaycast, type MeshBVH } from 'three-mesh-bvh';
import { triangleNormal } from '../core/analysis/slice';
import type { MeshRecord, Model } from './model';
import type { Viewer } from './viewer';

THREE.Mesh.prototype.raycast = acceleratedRaycast;

export interface PickHit {
  rec: MeshRecord;
  /** world-space hit point */
  point: THREE.Vector3;
  /** world-space normal of the triangle hit, facing the viewer */
  normal: THREE.Vector3;
  /** triangle index in the mesh's index buffer */
  triangle: number;
  /** on the cut face of a section (looking into the material through the cut), not on the surface */
  cap?: boolean;
}

/**
 * The surface under the cursor. Only meshes with a BVH take part: without one a ray against millions of triangles
 * would block the page, so picking simply starts working once the background BVH build is done.
 * `clip`: the kept side of a section; hits in the cut-away part are skipped.
 */
export function pick(viewer: Viewer, model: Model, clientX: number, clientY: number, clip: THREE.Plane | null = null): PickHit | null {
  const meshes = model.pickable();
  if (!meshes.length) return null;
  const raycaster = viewer.raycasterAt(clientX, clientY);
  raycaster.firstHitOnly = !clip;
  const hits = raycaster.intersectObjects(meshes, false);
  for (const h of hits) {
    if (clip && clip.distanceToPoint(h.point) < 0) continue;
    if (h.faceIndex == null || !h.face) continue;
    const rec = h.object.userData.record as MeshRecord;
    const normal = h.face.normal.clone().transformDirection(h.object.matrixWorld);
    if (normal.dot(raycaster.ray.direction) > 0) {
      // the inside of the surface: through a section that is the cut face, which is where the click belongs
      const onCut = clip ? raycaster.ray.intersectPlane(clip, new THREE.Vector3()) : null;
      if (onCut && onCut.distanceTo(raycaster.ray.origin) <= h.distance) {
        const n = clip!.normal.clone();
        if (n.dot(raycaster.ray.direction) > 0) n.negate();
        return { rec, point: onCut, normal: n, triangle: h.faceIndex, cap: true };
      }
      normal.negate();
    }
    return { rec, point: h.point.clone(), normal, triangle: h.faceIndex };
  }
  return null;
}

/** The hit moved onto the nearest corner of its triangle (Shift while measuring). Points on a cut face stay. */
export function snapToVertex(hit: PickHit): PickHit {
  if (hit.cap) return hit;
  const g = hit.rec.entry.geometry;
  const pos = g.getAttribute('position');
  const index = g.getIndex()!;
  const v = new THREE.Vector3();
  let best = hit.point;
  let bestD = Infinity;
  for (let k = 0; k < 3; k++) {
    v.fromBufferAttribute(pos, index.getX(hit.triangle * 3 + k)).applyMatrix4(hit.rec.mesh.matrixWorld);
    const d = v.distanceToSquared(hit.point);
    if (d < bestD) [best, bestD] = [v.clone(), d];
  }
  return { ...hit, point: best };
}

/** The nearest point on any shown mesh (snaps mirrored landmarks back onto the surface). */
export function closestOnSurface(model: Model, world: THREE.Vector3): PickHit | null {
  let best: PickHit | null = null;
  let bestD = Infinity;
  for (const mesh of model.pickable()) {
    const rec = mesh.userData.record as MeshRecord;
    const g = rec.entry.geometry;
    const local = world.clone().applyMatrix4(mesh.matrixWorld.clone().invert());
    const r = (g.boundsTree as MeshBVH).closestPointToPoint(local);
    if (!r) continue;
    const point = r.point.clone().applyMatrix4(mesh.matrixWorld);
    const d = point.distanceToSquared(world);
    if (d >= bestD) continue;
    bestD = d;
    const normal = triangleNormal(g.getAttribute('position').array, g.getIndex()!.array, r.faceIndex).transformDirection(mesh.matrixWorld);
    best = { rec, point, normal, triangle: r.faceIndex };
  }
  return best;
}

const occlusionRay = new THREE.Raycaster();

/** Something shown lies between the camera and `point` (a point on the surface). */
export function isOccluded(viewer: Viewer, model: Model, point: THREE.Vector3, clip: THREE.Plane | null): boolean {
  const cam = viewer.camera;
  cam.updateMatrixWorld();
  let origin: THREE.Vector3;
  let dir: THREE.Vector3;
  if (cam instanceof THREE.PerspectiveCamera) {
    origin = cam.position.clone();
    dir = point.clone().sub(origin);
  } else {
    dir = cam.getWorldDirection(new THREE.Vector3()).multiplyScalar(cam.far);
    origin = point.clone().sub(dir);
  }
  const dist = dir.length();
  if (dist < 1e-12) return false;
  occlusionRay.set(origin, dir.divideScalar(dist));
  // stop a little short of the point: its own surface must not count
  occlusionRay.far = dist - Math.max(dist * 2e-3, viewer.worldPerPixel(point) * 3);
  occlusionRay.firstHitOnly = !clip;
  for (const h of occlusionRay.intersectObjects(model.pickable(), false)) {
    if (clip && clip.distanceToPoint(h.point) < 0) continue;
    return true;
  }
  return false;
}
