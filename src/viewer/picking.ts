import * as THREE from 'three';
import { acceleratedRaycast } from 'three-mesh-bvh';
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
    const normal = h.face.normal.clone().transformDirection(h.object.matrixWorld);
    if (normal.dot(raycaster.ray.direction) > 0) normal.negate();
    return { rec: h.object.userData.record as MeshRecord, point: h.point.clone(), normal, triangle: h.faceIndex };
  }
  return null;
}
