import { Sphere, Vector3 } from 'three';
import type { MeshBVH } from 'three-mesh-bvh';
import { NO_VALUE } from './heat';
import { eachNeighbourhood, NB_STRIDE, sampleVertices, lowCorner } from './neighbors';

/** NB_STRIDE as a module constant: hot loops read it as a plain number */
const STRIDE = NB_STRIDE;

/** A neighbour facing more than 120° away is the other wall of a thin shell (or the far side of a fold): left out. */
const SAME_SIDE = -0.5;

/** the finest neighbourhood radius, in mean edge lengths: smaller ones hold too few vertices to fit */
export const FINEST = 2.5;

/**
 * Fits the surface around a point to its neighbours within `radius` (samples packed in `nb`, NB_STRIDE floats each;
 * those to look at are `nruns` stretches [runs[2i], runs[2i + 1]) of them), weighted by their distance with the
 * biweight (1 − d²/r²)², which is close to a Gaussian of σ = r / 2 and needs no exp. Writes the averaged unit normal to out[0..3) and,
 * with `curvature`, the principal curvatures k1 ≥ k2 to out[3], out[4] (1 / position units: positive where the
 * surface bulges out along its normals, negative in hollows); the normal is then the fit's at the point itself.
 *
 * The curvatures are the eigenvalues of the shape operator S, how the normal turns per unit of travel along the
 * surface: the neighbours' normals n and offsets d, both on the tangent plane of the mean normal, fitted by weighted
 * least squares as n ≈ S·d + c. Normals carry a sculpt's shape well (exporters write them smooth), and the constant
 * c keeps the point's own normal out of it, so a pore right under the point doesn't tilt the result.
 *
 * `q`: the point's own unit normal, only to tell its side of a thin shell. Returns false when too little is around
 * the point to say (fewer than 4 neighbours, or all of them along a line).
 */
export function fitSurface(
  nb: Float32Array,
  runs: Int32Array,
  nruns: number,
  px: number,
  py: number,
  pz: number,
  qx: number,
  qy: number,
  qz: number,
  radius: number,
  curvature: boolean,
  out: Float64Array,
): boolean {
  const r2 = radius * radius;
  const inv = 1 / r2;
  let W = 0;
  let used = 0;
  let snx = 0;
  let sny = 0;
  let snz = 0;
  let sdx = 0;
  let sdy = 0;
  let sdz = 0;
  let cxx = 0;
  let cxy = 0;
  let cxz = 0;
  let cyy = 0;
  let cyz = 0;
  let czz = 0;
  let gxx = 0;
  let gxy = 0;
  let gxz = 0;
  let gyx = 0;
  let gyy = 0;
  let gyz = 0;
  let gzx = 0;
  let gzy = 0;
  let gzz = 0;
  for (let run = 0; run < nruns; run++) {
    const end = runs[run * 2 + 1] * STRIDE;
    for (let o = runs[run * 2] * STRIDE; o < end; o += STRIDE) {
      const dx = nb[o] - px;
      const dy = nb[o + 1] - py;
      const dz = nb[o + 2] - pz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > r2) continue;
      const nx = nb[o + 3];
      const ny = nb[o + 4];
      const nz = nb[o + 5];
      if (nx * qx + ny * qy + nz * qz < SAME_SIDE) continue;
      const t = 1 - d2 * inv;
      const w = t * t;
      W += w;
      used++;
      snx += w * nx;
      sny += w * ny;
      snz += w * nz;
      if (!curvature) continue;
      const wx = w * dx;
      const wy = w * dy;
      const wz = w * dz;
      sdx += wx;
      sdy += wy;
      sdz += wz;
      cxx += wx * dx;
      cxy += wx * dy;
      cxz += wx * dz;
      cyy += wy * dy;
      cyz += wy * dz;
      czz += wz * dz;
      // G = Σ w·n·dᵀ
      gxx += nx * wx;
      gxy += nx * wy;
      gxz += nx * wz;
      gyx += ny * wx;
      gyy += ny * wy;
      gyz += ny * wz;
      gzx += nz * wx;
      gzy += nz * wy;
      gzz += nz * wz;
    }
  }
  const len = Math.sqrt(snx * snx + sny * sny + snz * snz);
  if (!used || !(len > 1e-9 * W)) return false;
  const mx = snx / len;
  const my = sny / len;
  const mz = snz / len;
  out[0] = mx;
  out[1] = my;
  out[2] = mz;
  if (!curvature) return true;
  if (used < 4) return false;
  // tangent basis u, v of the mean normal m
  let ux: number;
  let uy: number;
  let uz: number;
  if (Math.abs(mx) < 0.9) {
    ux = 1 - mx * mx;
    uy = -mx * my;
    uz = -mx * mz;
  } else {
    ux = -my * mx;
    uy = 1 - my * my;
    uz = -my * mz;
  }
  const ul = Math.sqrt(ux * ux + uy * uy + uz * uz);
  ux /= ul;
  uy /= ul;
  uz /= ul;
  const vx = my * uz - mz * uy;
  const vy = mz * ux - mx * uz;
  const vz = mx * uy - my * ux;
  // the offsets' covariance about their weighted mean, C = Σ w·d·dᵀ − s·sᵀ / W, on the tangent plane: M = Pᵀ C P
  cxx -= (sdx * sdx) / W;
  cxy -= (sdx * sdy) / W;
  cxz -= (sdx * sdz) / W;
  cyy -= (sdy * sdy) / W;
  cyz -= (sdy * sdz) / W;
  czz -= (sdz * sdz) / W;
  const cu0 = cxx * ux + cxy * uy + cxz * uz;
  const cu1 = cxy * ux + cyy * uy + cyz * uz;
  const cu2 = cxz * ux + cyz * uy + czz * uz;
  const cv0 = cxx * vx + cxy * vy + cxz * vz;
  const cv1 = cxy * vx + cyy * vy + cyz * vz;
  const cv2 = cxz * vx + cyz * vy + czz * vz;
  const m00 = ux * cu0 + uy * cu1 + uz * cu2;
  const m01 = ux * cv0 + uy * cv1 + uz * cv2;
  const m11 = vx * cv0 + vy * cv1 + vz * cv2;
  const det = m00 * m11 - m01 * m01;
  if (!(det > 1e-6 * (m00 + m11) * (m00 + m11))) return false;
  // N = Pᵀ G P (the mean normal has no tangent part, so the normals need no centring)
  const gu0 = gxx * ux + gxy * uy + gxz * uz;
  const gu1 = gyx * ux + gyy * uy + gyz * uz;
  const gu2 = gzx * ux + gzy * uy + gzz * uz;
  const gv0 = gxx * vx + gxy * vy + gxz * vz;
  const gv1 = gyx * vx + gyy * vy + gyz * vz;
  const gv2 = gzx * vx + gzy * vy + gzz * vz;
  const n00 = ux * gu0 + uy * gu1 + uz * gu2;
  const n01 = ux * gv0 + uy * gv1 + uz * gv2;
  const n10 = vx * gu0 + vy * gu1 + vz * gu2;
  const n11 = vx * gv0 + vy * gv1 + vz * gv2;
  // S = N M⁻¹, then its symmetric part
  const s00 = (n00 * m11 - n01 * m01) / det;
  const s01 = (n01 * m00 - n00 * m01) / det;
  const s10 = (n10 * m11 - n11 * m01) / det;
  const s11 = (n11 * m00 - n10 * m01) / det;
  const b = (s01 + s10) / 2;
  const h = (s00 + s11) / 2;
  const disc = Math.sqrt(((s00 - s11) / 2) ** 2 + b * b);
  out[3] = h + disc;
  out[4] = h - disc;
  // the mean normal belongs to the neighbours' centre, off the point where they crowd to one side (a border, denser
  // mesh): carried back to the point along the fit, n ≈ m − S·t̄
  const tu = (sdx * ux + sdy * uy + sdz * uz) / W;
  const tv = (sdx * vx + sdy * vy + sdz * vz) / W;
  const cu = -(s00 * tu + b * tv);
  const cv = -(b * tu + s11 * tv);
  const nx = mx + cu * ux + cv * vx;
  const ny = my + cu * uy + cv * vy;
  const nz = mz + cu * uz + cv * vz;
  const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
  if (nl > 0) {
    out[0] = nx / nl;
    out[1] = ny / nl;
    out[2] = nz / nl;
  }
  return true;
}

export interface CurvatureOptions {
  /** neighbourhood radius (position units) */
  radius: number;
  /** the mesh's mean edge length (position units): large neighbourhoods are gathered from samples (sampleSpacing) */
  edge: number;
}

/**
 * Where too few vertices are around to fit (a mesh can have coarse parts: the mean edge says little about them),
 * the fit is tried again at 2, 4 and 8 times the radius.
 */
export const WIDER = 3;

/** What `curvature` had to do beyond the radius asked for. */
export interface CurvatureReport {
  /** vertices fitted at a larger radius, and the largest one used (position units; 0 when none) */
  wider: number;
  widest: number;
}

/**
 * Sample spacing for a neighbourhood radius: about 120 samples within it (a surface crosses about 1.5·A / s² cells s
 * wide, so 1.5·π·5² ≈ 120), once that is fewer than the mesh has there; 0: every vertex counts.
 */
export function sampleSpacing(radius: number, edge: number): number {
  return radius / 5 >= 1.5 * edge ? radius / 5 : 0;
}

/**
 * Principal curvatures k1 ≥ k2 at the `queries` vertices, interleaved (two values per query; NO_VALUE where too
 * little is around a vertex). 1 / position units, positive where convex along the normals.
 */
export function curvature(
  position: Float32Array,
  normal: Float32Array,
  queries: Uint32Array,
  opts: CurvatureOptions,
  onProgress?: (p: number) => void,
  report?: CurvatureReport,
): Float32Array {
  const out = new Float32Array(queries.length * 2).fill(NO_VALUE);
  const fit = new Float64Array(5);
  // the vertices still to fit, and their places in `out`
  let pending = queries;
  let slot: Uint32Array | null = null;
  let radius = opts.radius;
  const origin = lowCorner(position);
  // the vertices samples are picked from: a wider pass picks among the last one's samples
  let pool: Uint32Array | null = null;
  for (let pass = 0; pass <= WIDER && pending.length; pass++, radius *= 2) {
    const spacing = sampleSpacing(radius, opts.edge);
    const samples: Uint32Array | null = spacing > 0 ? sampleVertices(position, normal, spacing, origin, pool) : pool;
    pool = samples;
    const these = pending;
    const at = slot;
    const failed = new Uint32Array(these.length);
    let nfailed = 0;
    eachNeighbourhood(
      position,
      normal,
      these,
      samples,
      radius,
      (q, nb, runs, nruns) => {
        const v = these[q] * 3;
        const nx = normal[v];
        const ny = normal[v + 1];
        const nz = normal[v + 2];
        const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
        if (!(len > 0)) return;
        if (!fitSurface(nb, runs, nruns, position[v], position[v + 1], position[v + 2], nx / len, ny / len, nz / len, radius, true, fit)) {
          failed[nfailed++] = q;
          return;
        }
        const o = at ? at[q] : q;
        out[o * 2] = fit[3];
        out[o * 2 + 1] = fit[4];
        if (pass && report) {
          report.wider++;
          report.widest = Math.max(report.widest, radius);
        }
      },
      pass === 0 && onProgress ? (p) => onProgress(p * 0.95) : undefined,
    );
    pending = new Uint32Array(nfailed);
    slot = new Uint32Array(nfailed);
    for (let i = 0; i < nfailed; i++) {
      pending[i] = these[failed[i]];
      slot[i] = at ? at[failed[i]] : failed[i];
    }
  }
  return out;
}

/**
 * The vertices of the triangles near a point (every one within `radius`, and some farther), packed for fitSurface
 * (one stretch, `runs`): a neighbourhood for one point (the hover read-out), through the mesh's BVH.
 */
export function gatherNear(
  bvh: MeshBVH,
  position: ArrayLike<number>,
  normal: ArrayLike<number>,
  index: ArrayLike<number>,
  point: Vector3,
  radius: number,
): { nb: Float32Array; runs: Int32Array } {
  const sphere = new Sphere(point, radius);
  const seen = new Set<number>();
  bvh.shapecast({
    intersectsBounds: (box) => box.intersectsSphere(sphere),
    intersectsTriangle: (_tri, t) => {
      seen.add(index[t * 3]);
      seen.add(index[t * 3 + 1]);
      seen.add(index[t * 3 + 2]);
      return false;
    },
  });
  const nb = new Float32Array(seen.size * STRIDE);
  let count = 0;
  for (const v of seen) {
    const i = v * 3;
    const nx = normal[i];
    const ny = normal[i + 1];
    const nz = normal[i + 2];
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (!(len > 0)) continue;
    const o = count * STRIDE;
    nb[o] = position[i];
    nb[o + 1] = position[i + 1];
    nb[o + 2] = position[i + 2];
    nb[o + 3] = nx / len;
    nb[o + 4] = ny / len;
    nb[o + 5] = nz / len;
    count++;
  }
  return { nb, runs: Int32Array.of(0, count) };
}

/**
 * Principal curvatures [k1, k2] at a point with a known unit normal (position frame), or null: the hover read-out.
 * Like `curvature`, a coarse part of the mesh is fitted at up to 8 times the radius.
 */
export function curvatureAt(
  bvh: MeshBVH,
  position: ArrayLike<number>,
  normal: ArrayLike<number>,
  index: ArrayLike<number>,
  point: Vector3,
  unitNormal: Vector3,
  radius: number,
): [number, number] | null {
  const fit = new Float64Array(5);
  for (let pass = 0; pass <= WIDER; pass++, radius *= 2) {
    const { nb, runs } = gatherNear(bvh, position, normal, index, point, radius);
    if (fitSurface(nb, runs, 1, point.x, point.y, point.z, unitNormal.x, unitNormal.y, unitNormal.z, radius, true, fit)) return [fit[3], fit[4]];
  }
  return null;
}

/** Mean curvature (the two principal ones averaged) or the one bent most, signed; NO_VALUE without a value. */
export function curvatureValue(k1: number, k2: number, show: 'mean' | 'max'): number {
  if (!(k1 < 1e29 && k1 > -1e29)) return NO_VALUE;
  return show === 'mean' ? (k1 + k2) / 2 : Math.abs(k1) >= Math.abs(k2) ? k1 : k2;
}
