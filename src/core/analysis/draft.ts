import { DoubleSide, Ray, type Vector3 } from 'three';
import type { MeshBVH } from 'three-mesh-bvh';
import { fitSurface, gatherNear } from './curvature';
import { hasValue, NO_VALUE } from './heat';
import { eachNeighbourhood, lowCorner, sampleVertices } from './neighbors';

/** An undercut's value is its draft angle moved this far out (degrees): |value| > UNDERCUT / 2 marks one. */
export const UNDERCUT = 1000;

export const isUndercut = (v: number): boolean => hasValue(v) && Math.abs(v) > UNDERCUT / 2;

/** The draft angle in a value (degrees), undercut or not. */
export const draftAngle = (v: number): number => (isUndercut(v) ? v - Math.sign(v) * UNDERCUT : v);

/** Surfaces closer than this to parallel with the pull (degrees) get no undercut test: their ray would graze them. */
const GRAZING = 0.1;

export interface DraftOptions {
  /** the pull direction (unit) in the frame `normalMatrix` takes normals to (the world) */
  pull: [number, number, number];
  /** normals from the position frame to the pull's: a 3×3 matrix, column-major (THREE.Matrix3.elements) */
  normalMatrix: number[];
  /** the pull direction in the position frame (unit): where the undercut rays go */
  ray: [number, number, number];
  /** the normals are averaged over this radius (position units) first; 0: the vertex normals as they are */
  radius: number;
  /** sample spacing for a large radius (see curvature's sampleSpacing); 0: every vertex */
  spacing: number;
  /** undercut rays start this far off the surface (along the averaged normal): texture shallower than that can't block them */
  lift: number;
  /** how far the rays look (position units) */
  far: number;
}

/**
 * The draft angle of a surface with unit normal n (position frame): its angle to the pull direction, positive where
 * it faces along the pull (the mould half that moves that way comes off it), negative where it faces back (the other
 * half's side). The side's way out, a ray along ±pull from just off the surface, must be clear: a blocked one makes
 * an undercut (the angle moved out by UNDERCUT).
 */
function draftOf(bvh: MeshBVH, ray: Ray, x: number, y: number, z: number, nx: number, ny: number, nz: number, opts: DraftOptions): number {
  const m = opts.normalMatrix;
  const wx = m[0] * nx + m[3] * ny + m[6] * nz;
  const wy = m[1] * nx + m[4] * ny + m[7] * nz;
  const wz = m[2] * nx + m[5] * ny + m[8] * nz;
  const wl = Math.sqrt(wx * wx + wy * wy + wz * wz);
  if (!(wl > 0)) return NO_VALUE;
  const [px, py, pz] = opts.pull;
  const angle = (Math.asin(Math.max(-1, Math.min(1, (wx * px + wy * py + wz * pz) / wl))) * 180) / Math.PI;
  if (Math.abs(angle) < GRAZING) return angle;
  const sign = angle > 0 ? 1 : -1;
  ray.origin.set(x + nx * opts.lift, y + ny * opts.lift, z + nz * opts.lift);
  ray.direction.set(sign * opts.ray[0], sign * opts.ray[1], sign * opts.ray[2]);
  return bvh.raycastFirst(ray, DoubleSide, 0, opts.far) ? angle + sign * UNDERCUT : angle;
}

/**
 * Draft angles at the `queries` vertices (degrees, see draftOf), from their normals averaged over `opts.radius` (the
 * surface fitted there, see fitSurface) so that pores and fine wrinkles don't speckle the result. NO_VALUE where a
 * vertex has no normal.
 */
export function draft(position: Float32Array, normal: Float32Array, bvh: MeshBVH, queries: Uint32Array, opts: DraftOptions, onProgress?: (p: number) => void): Float32Array {
  const out = new Float32Array(queries.length).fill(NO_VALUE);
  const ray = new Ray();
  const fit = new Float64Array(5);
  const one = (q: number, nb: Float32Array | null, runs: Int32Array | null, nruns: number) => {
    const v = queries[q] * 3;
    let nx = normal[v];
    let ny = normal[v + 1];
    let nz = normal[v + 2];
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (!(len > 0)) return;
    nx /= len;
    ny /= len;
    nz /= len;
    const x = position[v];
    const y = position[v + 1];
    const z = position[v + 2];
    if (nb && runs && (fitSurface(nb, runs, nruns, x, y, z, nx, ny, nz, opts.radius, true, fit) || fitSurface(nb, runs, nruns, x, y, z, nx, ny, nz, opts.radius, false, fit))) {
      nx = fit[0];
      ny = fit[1];
      nz = fit[2];
    }
    out[q] = draftOf(bvh, ray, x, y, z, nx, ny, nz, opts);
  };
  if (opts.radius > 0) {
    const samples = opts.spacing > 0 ? sampleVertices(position, normal, opts.spacing, lowCorner(position)) : null;
    eachNeighbourhood(position, normal, queries, samples, opts.radius, one, onProgress);
  } else {
    const step = Math.max(1, Math.floor(queries.length / 100));
    for (let q = 0; q < queries.length; q++) {
      one(q, null, null, 0);
      if (onProgress && q % step === 0) onProgress(q / queries.length);
    }
  }
  return out;
}

/** Draft angle at a point with a known unit normal (position frame), see draftOf: the hover read-out. */
export function draftAt(
  bvh: MeshBVH,
  position: ArrayLike<number>,
  normal: ArrayLike<number>,
  index: ArrayLike<number>,
  point: Vector3,
  unitNormal: Vector3,
  opts: DraftOptions,
): number {
  let { x: nx, y: ny, z: nz } = unitNormal;
  if (opts.radius > 0) {
    const { nb, runs } = gatherNear(bvh, position, normal, index, point, opts.radius);
    const fit = new Float64Array(5);
    if (fitSurface(nb, runs, 1, point.x, point.y, point.z, nx, ny, nz, opts.radius, true, fit) || fitSurface(nb, runs, 1, point.x, point.y, point.z, nx, ny, nz, opts.radius, false, fit)) [nx, ny, nz] = fit;
  }
  return draftOf(bvh, new Ray(), point.x, point.y, point.z, nx, ny, nz, opts);
}
