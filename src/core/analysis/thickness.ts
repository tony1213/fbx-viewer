import { DoubleSide, Ray, Vector3, type Intersection } from 'three';
import type { MeshBVH } from 'three-mesh-bvh';
import { NO_VALUE } from './heat';

export interface ThicknessOptions {
  /** hits closer than this are the surface the ray starts on (file units) */
  near: number;
  /** walls thicker than this count as none found (file units) */
  far: number;
}

/**
 * An exit followed by a re-entry within this fraction of the distance travelled is surface texture (a pore, a crease
 * the ray grazes), not the far wall: the ray goes on.
 */
const TEXTURE_GAP = 0.25;

const MORE = -1;

/**
 * Distance along `ray` (starting just inside the material, at a surface) to where it leaves the material for good,
 * or NO_VALUE. Every surface crossed counts: one facing away from the ray is a way out, one facing it a way in.
 * Coincident faces cancel out (a sheet of two back-to-back faces, a duplicate), so do brief trips outside
 * (TEXTURE_GAP). A ray that never gets out (no far wall within `far`, an open sheet) or starts outside (normals
 * pointing into the material) gives NO_VALUE.
 *
 * `guess`: how far to look first (walls nearby are usually alike); the search goes farther only when needed.
 */
export function wallAlong(bvh: MeshBVH, ray: Ray, opts: ThicknessOptions, guess = opts.far): number {
  let reach = Math.min(opts.far, Math.max(guess, opts.near * 16));
  for (;;) {
    const r = walkHits(bvh.raycast(ray, DoubleSide, opts.near, reach), ray, opts.near, reach < opts.far ? reach : Infinity);
    if (r !== MORE) return r;
    if (reach >= opts.far) return NO_VALUE;
    reach = Math.min(opts.far, reach * 2.5);
  }
}

/** The crossing walk over the hits up to `reach`: MORE when what lies beyond it could change the answer. */
function walkHits(hits: Intersection[], ray: Ray, near: number, reach: number): number {
  hits.sort((a, b) => a.distance - b.distance);
  // crossings: +1 out of the material, −1 into it; hits closer together than `near` are one crossing
  const at: number[] = [];
  const out: number[] = [];
  for (const h of hits) {
    const s = h.face && h.face.normal.dot(ray.direction) > 0 ? 1 : -1;
    if (at.length && h.distance - at[at.length - 1] < near) out[out.length - 1] += s;
    else {
      at.push(h.distance);
      out.push(s);
    }
  }
  let depth = 1;
  for (let i = 0; i < at.length; i++) {
    depth -= out[i];
    if (depth > 0 || !out[i]) continue;
    let j = i + 1;
    while (j < at.length && !out[j]) j++;
    const gap = TEXTURE_GAP * at[i];
    if (j < at.length && out[j] < 0 && at[j] - at[i] <= gap) continue;
    // a way back in could still come beyond what was searched
    if (j >= at.length && at[i] + gap + near > reach) return MORE;
    return at[i];
  }
  return MORE;
}

/**
 * Wall thickness at mesh vertices: from the vertex along the inward normal to where the ray leaves the material
 * (wallAlong). NO_VALUE where it never does (an open sheet) or where the normal points into the material.
 *
 * `vertices`: only these (for a quick result on the interaction proxy's vertices); else every vertex.
 */
export function thickness(
  bvh: MeshBVH,
  position: Float32Array,
  normal: Float32Array,
  vertices: Uint32Array | null,
  opts: ThicknessOptions,
  onProgress?: (p: number) => void,
): Float32Array {
  const count = vertices ? vertices.length : position.length / 3;
  const out = new Float32Array(count);
  const ray = new Ray();
  const o = ray.origin;
  const d = ray.direction;
  const step = Math.max(1, Math.floor(count / 100));
  let guess = opts.far;
  for (let i = 0; i < count; i++) {
    const v = (vertices ? vertices[i] : i) * 3;
    const nx = normal[v], ny = normal[v + 1], nz = normal[v + 2];
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (!(len > 0)) {
      out[i] = NO_VALUE;
      continue;
    }
    o.set(position[v], position[v + 1], position[v + 2]);
    d.set(-nx / len, -ny / len, -nz / len);
    const w = wallAlong(bvh, ray, opts, guess);
    out[i] = w;
    if (w !== NO_VALUE) guess = 1.5 * w + opts.near;
    if (onProgress && i % step === 0) onProgress(i / count);
  }
  return out;
}

/** Thickness at a point with a known (smooth) outward normal: the hover read-out. NO_VALUE when none. */
export function thicknessAt(bvh: MeshBVH, point: Vector3, outward: Vector3, opts: ThicknessOptions): number {
  return wallAlong(bvh, new Ray(point.clone(), outward.clone().normalize().negate()), opts);
}
