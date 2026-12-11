import type { MeshGroup } from '../fbx/geometry';

/** One mesh to write: a geometry as one node draws it. */
export interface ExportPart {
  name: string;
  /** mesh coordinates (MeshData: relative to its origin) */
  position: Float32Array;
  normal: Float32Array | null;
  /** linear RGBA, normalized 16-bit */
  color: Uint16Array | null;
  uv: Float32Array | null;
  index: Uint32Array;
  /** `material` indexes ExportJob.materials */
  groups: MeshGroup[];
  /** mesh coordinates → output coordinates: 4×4, column-major (node placement, user placement, unit, axes) */
  matrix: ArrayLike<number>;
}

export interface ExportMaterial {
  name: string;
  /** sRGB 0..1 */
  color: [number, number, number];
  opacity: number;
  /** base colour image (PNG or JPEG bytes), GLB only */
  texture: Uint8Array | null;
}

export interface ExportJob {
  parts: ExportPart[];
  materials: ExportMaterial[];
  /** write vertex colours (PLY, OBJ, GLB) */
  colors: boolean;
  /** "mm", "m", …: written into the file's header comment (STL, PLY, OBJ) */
  unit: string;
}

/** A writer's output: its size (exact, or an estimate for text) and its bytes in pieces of a few MB. */
export interface ExportOutput {
  size: number;
  chunks: Generator<Uint8Array<ArrayBuffer>>;
}

/** Vertices or triangles per piece: keeps each piece around 4–8 MB. */
export const BATCH = 200_000;

export const GENERATOR = 'FBX 查看器';

/** Transforms points and normals of one part. */
export class Transform {
  readonly flip: boolean;
  private readonly m: number[];
  /** inverse transpose of the upper 3×3 (row-major) */
  private readonly n: number[];

  constructor(matrix: ArrayLike<number>) {
    const m = Array.from(matrix);
    this.m = m;
    // columns: (m0 m1 m2) (m4 m5 m6) (m8 m9 m10)
    const [a, b, c, d, e, f, g, h, i] = [m[0], m[4], m[8], m[1], m[5], m[9], m[2], m[6], m[10]];
    const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
    this.flip = det < 0;
    const s = 1 / (det || 1);
    // inverse transpose = cofactor matrix / det
    this.n = [(e * i - f * h) * s, -(d * i - f * g) * s, (d * h - e * g) * s, -(b * i - c * h) * s, (a * i - c * g) * s, -(a * h - b * g) * s, (b * f - c * e) * s, -(a * f - c * d) * s, (a * e - b * d) * s];
  }

  /** points `from` … `to` (vertex numbers) of `src` into `out` (starting at 0) */
  points(src: Float32Array, from: number, to: number, out: Float32Array): void {
    const m = this.m;
    for (let v = from, o = 0; v < to; v++, o += 3) {
      const x = src[v * 3];
      const y = src[v * 3 + 1];
      const z = src[v * 3 + 2];
      out[o] = m[0] * x + m[4] * y + m[8] * z + m[12];
      out[o + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
      out[o + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
    }
  }

  normals(src: Float32Array, from: number, to: number, out: Float32Array): void {
    const n = this.n;
    for (let v = from, o = 0; v < to; v++, o += 3) {
      const x = src[v * 3];
      const y = src[v * 3 + 1];
      const z = src[v * 3 + 2];
      const nx = n[0] * x + n[1] * y + n[2] * z;
      const ny = n[3] * x + n[4] * y + n[5] * z;
      const nz = n[6] * x + n[7] * y + n[8] * z;
      const len = Math.hypot(nx, ny, nz) || 1;
      out[o] = nx / len;
      out[o + 1] = ny / len;
      out[o + 2] = nz / len;
    }
  }
}

/** Linear 16-bit → sRGB 8-bit. */
const SRGB8 = (() => {
  const t = new Uint8Array(4096);
  for (let i = 0; i < 4096; i++) {
    const c = i / 4095;
    const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
    t[i] = Math.round(Math.min(1, Math.max(0, s)) * 255);
  }
  return t;
})();

export const linear16ToSrgb8 = (v: number) => SRGB8[v >> 4];

export const srgbToLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));

/** sRGB 8-bit colour of a part's vertices without vertex colours: its first material's. */
export function partColor(job: ExportJob, part: ExportPart): [number, number, number] {
  const m = job.materials[part.groups[0]?.material ?? -1];
  const c = m ? m.color : [0.8, 0.8, 0.8];
  return [Math.round(c[0] * 255), Math.round(c[1] * 255), Math.round(c[2] * 255)];
}

/** ASCII header text with non-ASCII characters replaced (STL and PLY headers are ASCII). */
export const ascii = (s: string) => s.replace(/[^\x20-\x7e]/g, '_');

export const totalVertices = (job: ExportJob) => job.parts.reduce((s, p) => s + p.position.length / 3, 0);
export const totalTriangles = (job: ExportJob) => job.parts.reduce((s, p) => s + p.index.length / 3, 0);
