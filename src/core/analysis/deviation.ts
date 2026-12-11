import { Triangle, Vector3 } from 'three';
import type { HitPointInfo, MeshBVH } from 'three-mesh-bvh';
import { NO_VALUE } from './heat';

/** The surface compared against: its arrays and BVH (indirect, over `index` as given). */
export interface Reference {
  bvh: MeshBVH;
  position: Float32Array;
  index: Uint32Array;
  /** vertex normals give the inside / outside of points near edges and corners; else the face's own normal */
  normal: Float32Array | null;
}

const _a = new Vector3();
const _b = new Vector3();
const _c = new Vector3();
const _n = new Vector3();
const _bary = new Vector3();
const _tmp = new Vector3();

/**
 * Signed distance from `p` to the reference surface: positive on the side its normals point to (outside), negative
 * inside. NO_VALUE beyond `far`. `hit` is reused for the closest point.
 */
export function signedDistance(ref: Reference, p: Vector3, far: number, hit: HitPointInfo = { point: new Vector3(), distance: 0, faceIndex: 0 }): number {
  const r = ref.bvh.closestPointToPoint(p, hit, 0, far);
  if (!r) return NO_VALUE;
  const t = r.faceIndex * 3;
  const ia = ref.index[t], ib = ref.index[t + 1], ic = ref.index[t + 2];
  const P = ref.position;
  _a.fromArray(P, ia * 3);
  _b.fromArray(P, ib * 3);
  _c.fromArray(P, ic * 3);
  const N = ref.normal;
  if (N) {
    Triangle.getBarycoord(r.point, _a, _b, _c, _bary);
    _n.fromArray(N, ia * 3).multiplyScalar(_bary.x);
    _n.addScaledVector(_tmp.fromArray(N, ib * 3), _bary.y);
    _n.addScaledVector(_tmp.fromArray(N, ic * 3), _bary.z);
    if (_n.lengthSq() < 1e-20) Triangle.getNormal(_a, _b, _c, _n);
  } else {
    Triangle.getNormal(_a, _b, _c, _n);
  }
  const side = _tmp.subVectors(p, r.point).dot(_n);
  return side < 0 ? -r.distance : r.distance;
}

/**
 * Signed distances (see signedDistance) of `points` (xyz triples, already in the reference's frame and units) to the
 * reference surface.
 */
export function deviation(ref: Reference, points: Float32Array, far: number, onProgress?: (p: number) => void): Float32Array {
  const count = points.length / 3;
  const out = new Float32Array(count);
  const p = new Vector3();
  const hit: HitPointInfo = { point: new Vector3(), distance: 0, faceIndex: 0 };
  const step = Math.max(1, Math.floor(count / 100));
  for (let i = 0; i < count; i++) {
    p.fromArray(points, i * 3);
    out[i] = signedDistance(ref, p, far, hit);
    if (onProgress && i % step === 0) onProgress(i / count);
  }
  return out;
}
