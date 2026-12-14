import { Matrix3, ShapeUtils, Vector2, type Matrix4 } from 'three';
import type { DecodedArray } from './arrays';
import { childNode, isArray, leaf, str, type FbxArray, type FbxNode } from './types';

export interface MeshGroup {
  /** first index (not triangle) of the range */
  start: number;
  count: number;
  /** material slot of the model (index into its materialIds) */
  material: number;
}

export interface MeshStats {
  controlPoints: number;
  vertices: number;
  polygons: number;
  triangles: number;
  /** polygons with fewer than 3 corners (dropped) */
  degenerate: number;
  /** polygons with more than 4 corners (triangulated with earcut) */
  ngons: number;
}

/** A converted Geometry: typed arrays ready for a three.js BufferGeometry, transferred from the worker. */
export interface MeshData {
  geometryId: string;
  name: string;
  /** xyz relative to `origin`, which the mesh is placed at (keeps float32 precise far from the file origin) */
  position: Float32Array<ArrayBuffer>;
  origin: [number, number, number];
  normal: Float32Array<ArrayBuffer> | null;
  /** RGBA in linear colour space, normalized uint16 */
  color: Uint16Array<ArrayBuffer> | null;
  uv: Float32Array<ArrayBuffer> | null;
  index: Uint32Array<ArrayBuffer>;
  /**
   * Meshes whose vertices were split (per-corner normals, UV seams): the control point of every vertex. Vertices
   * with the same control point sit at the same place, so this welds the surface back together for cut lines and
   * topology. Null when every vertex is its own control point.
   */
  weld: Uint32Array<ArrayBuffer> | null;
  groups: MeshGroup[];
  /** bounds in the geometry's own space (after the geometric transform), file units */
  min: [number, number, number];
  max: [number, number, number];
  /** file units² and file units³; the volume is meaningful only for closed meshes */
  area: number;
  volume: number;
  /** the file stored normals (false: computed here) */
  fileNormals: boolean;
  stats: MeshStats;
  warnings: string[];
}

export type Decode = (a: FbxArray) => Promise<DecodedArray>;

type Mapping = 'vertex' | 'corner' | 'polygon' | 'all';

interface Layer {
  mapping: Mapping;
  data: DecodedArray;
  index: DecodedArray | null;
}

const MAPPING: Record<string, Mapping> = {
  ByVertice: 'vertex',
  ByVertex: 'vertex',
  ByControlPoint: 'vertex',
  ByPolygonVertex: 'corner',
  ByPolygon: 'polygon',
  AllSame: 'all',
};

function arrayOf(node: FbxNode | undefined, name: string): FbxArray | null {
  const v = childNode(node, name)?.props[0];
  return isArray(v) ? v : null;
}

/** Reads a LayerElement (first of its kind) and decodes its arrays. Null when absent or unusable. */
async function readLayer(geo: FbxNode, element: string, dataName: string, indexNames: string[], decode: Decode, warnings: string[]): Promise<Layer | null> {
  const el = childNode(geo, element);
  if (!el) return null;
  const dataArr = arrayOf(el, dataName);
  if (!dataArr || dataArr.length === 0) return null;
  const mappingName = str(leaf(el, 'MappingInformationType'));
  const mapping = MAPPING[mappingName];
  if (!mapping) {
    warnings.push(`${element} 的映射方式 ${mappingName || '(空)'} 不受支持，已忽略`);
    return null;
  }
  const reference = str(leaf(el, 'ReferenceInformationType'));
  let index: DecodedArray | null = null;
  if (reference === 'IndexToDirect' || reference === 'Index') {
    for (const n of indexNames) {
      const a = arrayOf(el, n);
      if (a) {
        index = await decode(a);
        break;
      }
    }
  }
  return { mapping, data: await decode(dataArr), index };
}

/** Source element of a layer for corner k of polygon p at control point v. */
function sourceOf(layer: Layer, k: number, p: number, v: number): number {
  const i = layer.mapping === 'vertex' ? v : layer.mapping === 'corner' ? k : layer.mapping === 'polygon' ? p : 0;
  return layer.index ? Number(layer.index[i]) : i;
}

// sRGB → linear, for 16-bit quantized inputs
let srgbLut: Uint16Array | null = null;
function srgbToLinear16(c: number): number {
  if (!srgbLut) {
    srgbLut = new Uint16Array(65536);
    for (let i = 0; i < 65536; i++) {
      const s = i / 65535;
      const l = s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      srgbLut[i] = Math.round(l * 65535);
    }
  }
  const q = c <= 0 ? 0 : c >= 1 ? 65535 : Math.round(c * 65535);
  return srgbLut[q];
}

const alpha16 = (a: number) => (a <= 0 ? 0 : a >= 1 ? 65535 : Math.round(a * 65535));

/**
 * Splits polygons into triangles, as triples of corner indices (positions in PolygonVertexIndex).
 * Quads are cut along the diagonal that keeps both triangles facing the polygon's way; larger polygons go through
 * earcut on the polygon's best-fit plane (Newell normal). `polygonOfTriangle` holds file polygon numbers (polygons
 * with fewer than 3 corners included), which is how ByPolygon layers are indexed.
 */
function triangulate(
  pvi: Int32Array,
  triangleCount: number,
  cp: ArrayLike<number>,
  needPolygon: boolean,
): { corners: Uint32Array<ArrayBuffer>; polygonOfTriangle: Uint32Array<ArrayBuffer> | null } {
  const corners = new Uint32Array(triangleCount * 3);
  const polygonOfTriangle = needPolygon ? new Uint32Array(triangleCount) : null;
  let t = 0;
  let start = 0;
  let filePoly = 0;
  const pos = (k: number, out: number[]) => {
    const raw = pvi[k];
    const v = (raw < 0 ? ~raw : raw) * 3;
    out[0] = cp[v];
    out[1] = cp[v + 1];
    out[2] = cp[v + 2];
  };
  const a = [0, 0, 0];
  const b = [0, 0, 0];
  const c = [0, 0, 0];
  const d = [0, 0, 0];
  const emit = (k0: number, k1: number, k2: number) => {
    corners[t * 3] = k0;
    corners[t * 3 + 1] = k1;
    corners[t * 3 + 2] = k2;
    if (polygonOfTriangle) polygonOfTriangle[t] = filePoly;
    t++;
  };
  const newell = (ring: number[][]) => {
    let nx = 0;
    let ny = 0;
    let nz = 0;
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i];
      const q = ring[(i + 1) % ring.length];
      nx += (p[1] - q[1]) * (p[2] + q[2]);
      ny += (p[2] - q[2]) * (p[0] + q[0]);
      nz += (p[0] - q[0]) * (p[1] + q[1]);
    }
    return [nx, ny, nz];
  };
  for (let k = 0; k < pvi.length; k++) {
    if (pvi[k] >= 0) continue;
    const n = k - start + 1;
    if (n === 3) {
      emit(start, start + 1, start + 2);
    } else if (n === 4) {
      pos(start, a);
      pos(start + 1, b);
      pos(start + 2, c);
      pos(start + 3, d);
      const [nx, ny, nz] = newell([a, b, c, d]);
      const facing = (p: number[], q: number[], r: number[]) => {
        const ux = q[0] - p[0];
        const uy = q[1] - p[1];
        const uz = q[2] - p[2];
        const vx = r[0] - p[0];
        const vy = r[1] - p[1];
        const vz = r[2] - p[2];
        return (uy * vz - uz * vy) * nx + (uz * vx - ux * vz) * ny + (ux * vy - uy * vx) * nz;
      };
      if (facing(a, b, c) >= 0 && facing(a, c, d) >= 0) {
        emit(start, start + 1, start + 2);
        emit(start, start + 2, start + 3);
      } else {
        emit(start + 1, start + 2, start + 3);
        emit(start + 1, start + 3, start);
      }
    } else if (n > 4) {
      const ring: number[][] = [];
      for (let i = 0; i < n; i++) {
        const p = [0, 0, 0];
        pos(start + i, p);
        ring.push(p);
      }
      const [nx, ny, nz] = newell(ring);
      // project onto the plane of the largest normal component so that the polygon runs counter-clockwise
      const ax = Math.abs(nx);
      const ay = Math.abs(ny);
      const az = Math.abs(nz);
      const contour = ring.map((p) =>
        az >= ax && az >= ay ? new Vector2(p[0], nz >= 0 ? p[1] : -p[1]) : ax >= ay ? new Vector2(p[1], nx >= 0 ? p[2] : -p[2]) : new Vector2(p[2], ny >= 0 ? p[0] : -p[0]),
      );
      let tris = ShapeUtils.triangulateShape(contour.slice(), []);
      if (tris.length !== n - 2) {
        // earcut gave up (self-intersecting or repeated points): fall back to a fan
        tris = [];
        for (let i = 1; i < n - 1; i++) tris.push([0, i, i + 1]);
      }
      for (const [i0, i1, i2] of tris) {
        // keep the polygon's winding: counter-clockwise in the projection
        const p0 = contour[i0];
        const p1 = contour[i1];
        const p2 = contour[i2];
        const area2 = (p1.x - p0.x) * (p2.y - p0.y) - (p1.y - p0.y) * (p2.x - p0.x);
        if (area2 >= 0) emit(start + i0, start + i1, start + i2);
        else emit(start + i0, start + i2, start + i1);
      }
    }
    start = k + 1;
    filePoly++;
  }
  if (t !== triangleCount) throw new Error('三角化结果与面数不符');
  return { corners, polygonOfTriangle };
}

/** Typed open-addressing hash of corner keys (control point, normal, uv, colour source indices) → vertex. */
class CornerTable {
  private readonly keys: Int32Array;
  private readonly vals: Int32Array;
  private readonly mask: number;
  size = 0;

  constructor(capacityHint: number) {
    let cap = 16;
    while (cap < capacityHint * 2) cap *= 2;
    this.mask = cap - 1;
    this.keys = new Int32Array(cap * 4);
    this.vals = new Int32Array(cap).fill(-1);
  }

  /** Vertex for the key, or a new one (returned as ~index so callers know it is new). */
  lookup(k0: number, k1: number, k2: number, k3: number): number {
    let h = Math.imul(k0, 0x9e3779b1) ^ Math.imul(k1 + 0x7f4a7c15, 0x85ebca77) ^ Math.imul(k2 + 0x165667b1, 0xc2b2ae3d) ^ Math.imul(k3 + 0x27d4eb2f, 0x27d4eb2f);
    h ^= h >>> 15;
    for (let i = h & this.mask; ; i = (i + 1) & this.mask) {
      const v = this.vals[i];
      if (v === -1) {
        const o = i * 4;
        this.keys[o] = k0;
        this.keys[o + 1] = k1;
        this.keys[o + 2] = k2;
        this.keys[o + 3] = k3;
        this.vals[i] = this.size;
        return ~this.size++;
      }
      const o = i * 4;
      if (this.keys[o] === k0 && this.keys[o + 1] === k1 && this.keys[o + 2] === k2 && this.keys[o + 3] === k3) return v;
    }
  }
}

function toFloat64(a: DecodedArray): ArrayLike<number> {
  if (a instanceof BigInt64Array) return Float64Array.from(a, Number);
  return a as ArrayLike<number>;
}

function toInt32(a: DecodedArray): Int32Array {
  if (a instanceof Int32Array) return a;
  if (a instanceof BigInt64Array) return Int32Array.from(a, Number);
  return Int32Array.from(a as ArrayLike<number>);
}

export interface ConvertOptions {
  decode: Decode;
  /** geometric transform of the (first) model using this geometry */
  geometric: Matrix4 | null;
  onStage?: (stage: string) => void;
}

/**
 * Converts an FBX Geometry (Mesh) node to MeshData.
 *
 * Indexed fast path: when normals, UVs and colours are per control point (ByVertice) or constant (AllSame), the
 * control points are the vertices and PolygonVertexIndex becomes the index buffer, in place for all-triangle meshes.
 * This is what keeps an 11.7 million-triangle sculpt at ~330 MB instead of several GB. Otherwise vertices are split
 * per distinct (control point, normal, uv, colour) source combination.
 *
 * Arrays are decoded one at a time and dropped as soon as they are converted.
 */
export async function convertGeometry(id: string, name: string, geo: FbxNode, opts: ConvertOptions): Promise<MeshData | null> {
  const { decode, geometric } = opts;
  const stage = opts.onStage ?? (() => {});
  const warnings: string[] = [];
  const verticesArr = arrayOf(geo, 'Vertices');
  const pviArr = arrayOf(geo, 'PolygonVertexIndex');
  if (!verticesArr || !pviArr || verticesArr.length < 9 || pviArr.length < 3) return null;

  // layers are decoded when first needed and released after use, so at most one big array is alive at a time
  const LAYERS = {
    normal: ['LayerElementNormal', 'Normals', ['NormalsIndex', 'NormalIndex']],
    uv: ['LayerElementUV', 'UV', ['UVIndex']],
    color: ['LayerElementColor', 'Colors', ['ColorIndex']],
  } as const;
  type LayerName = keyof typeof LAYERS;
  const cache = new Map<LayerName, Layer | null>();
  const layer = async (which: LayerName): Promise<Layer | null> => {
    if (!cache.has(which)) {
      const [el, data, idx] = LAYERS[which];
      cache.set(which, await readLayer(geo, el, data, [...idx], decode, warnings));
    }
    return cache.get(which)!;
  };
  const release = (which: LayerName) => cache.set(which, null);
  const mappingOf = (which: LayerName): Mapping | undefined => {
    const el = childNode(geo, LAYERS[which][0]);
    return el ? MAPPING[str(leaf(el, 'MappingInformationType'))] : undefined;
  };

  // --- control points -------------------------------------------------------
  stage('vertices');
  let cp = toFloat64(await decode(verticesArr));
  const cpCount = Math.floor(cp.length / 3);
  if (geometric) {
    const m = geometric.elements;
    const out = new Float64Array(cpCount * 3);
    for (let i = 0; i < cpCount * 3; i += 3) {
      const x = cp[i];
      const y = cp[i + 1];
      const z = cp[i + 2];
      out[i] = m[0] * x + m[4] * y + m[8] * z + m[12];
      out[i + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
      out[i + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
    }
    cp = out;
  }
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < cpCount * 3; i += 3) {
    for (let j = 0; j < 3; j++) {
      const v = cp[i + j];
      if (v < min[j]) min[j] = v;
      if (v > max[j]) max[j] = v;
    }
  }
  if (!Number.isFinite(min[0] + min[1] + min[2] + max[0] + max[1] + max[2])) {
    warnings.push('顶点坐标中有非法数值（NaN / 无穷大）');
    for (let j = 0; j < 3; j++) {
      if (!Number.isFinite(min[j])) min[j] = 0;
      if (!Number.isFinite(max[j])) max[j] = 0;
    }
  }
  const origin: [number, number, number] = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];

  // --- polygons -------------------------------------------------------------
  stage('index');
  const pviDecoded = await decode(pviArr);
  // ASCII arrays belong to the document: copy before the in-place conversion below
  const pvi = pviArr.values ? Int32Array.from(pviDecoded as ArrayLike<number>) : toInt32(pviDecoded);
  let polygonCount = 0;
  let filePolygons = 0;
  let triangleCount = 0;
  let degenerate = 0;
  let ngons = 0;
  let maxIndex = 0;
  {
    let start = 0;
    for (let k = 0; k < pvi.length; k++) {
      const raw = pvi[k];
      const v = raw < 0 ? ~raw : raw;
      if (v > maxIndex) maxIndex = v;
      if (raw >= 0) continue;
      const n = k - start + 1;
      if (n >= 3) {
        triangleCount += n - 2;
        if (n > 4) ngons++;
        polygonCount++;
      } else degenerate++;
      filePolygons++;
      start = k + 1;
    }
    if (start !== pvi.length) warnings.push('最后一个多边形没有结束标记，已忽略');
  }
  if (maxIndex >= cpCount) throw new Error(`几何体「${name}」的面引用了不存在的顶点（文件可能已损坏）`);
  if (degenerate) warnings.push(`有 ${degenerate} 个少于 3 个顶点的面，已跳过`);
  if (triangleCount === 0) return null;

  // --- materials: per file polygon; −1 and out-of-range values fall back to slot 0, as in FBXLoader -------
  stage('attributes');
  const materialLayer = await readLayer(geo, 'LayerElementMaterial', 'Materials', [], decode, warnings);
  let polygonMaterial: Int32Array | null = null;
  let singleMaterial = 0;
  if (materialLayer) {
    const mats = materialLayer.data;
    if (materialLayer.mapping === 'polygon' && mats.length >= filePolygons) {
      const first = Number(mats[0]);
      let uniform = true;
      let negative = false;
      for (let i = 0; i < filePolygons; i++) {
        const m = Number(mats[i]);
        if (m < 0) negative = true;
        if (m !== first) uniform = false;
      }
      if (negative) warnings.push('材质索引中有负数（-1），已按第 1 个材质显示');
      if (uniform) singleMaterial = Math.max(0, first);
      else polygonMaterial = toInt32(mats);
    } else {
      singleMaterial = Math.max(0, Number(mats[0]) || 0);
    }
  }

  const perVertex = (m: Mapping | undefined) => m === undefined || m === 'vertex' || m === 'all';
  const fast = perVertex(mappingOf('normal')) && perVertex(mappingOf('uv')) && perVertex(mappingOf('color'));
  const allTriangles = degenerate === 0 && triangleCount === polygonCount && pvi.length === triangleCount * 3;

  // --- vertices and index -----------------------------------------------------
  stage('triangles');
  let index: Uint32Array<ArrayBuffer>;
  let vertexCount: number;
  /** split path: vertex → control point, and vertex → corner that created it (attribute lookups) */
  let cpOfVertex: Uint32Array | null = null;
  let cornerOfVertex: Uint32Array | null = null;
  /** file polygon of each corner (split path) */
  let polygonOfCorner: Uint32Array | null = null;
  let polygonOfTriangle: Uint32Array | null = null;

  if (fast && allTriangles && !polygonMaterial) {
    // in place: the Int32 buffer becomes the Uint32 index (every third value is a polygon end, stored as ~v)
    index = new Uint32Array(pvi.buffer as ArrayBuffer, pvi.byteOffset, pvi.length);
    for (let k = 2; k < pvi.length; k += 3) pvi[k] = ~pvi[k];
    vertexCount = cpCount;
  } else {
    const tri = triangulate(pvi, triangleCount, cp, polygonMaterial !== null);
    polygonOfTriangle = tri.polygonOfTriangle;
    const corners = tri.corners;
    if (fast) {
      for (let i = 0; i < corners.length; i++) {
        const raw = pvi[corners[i]];
        corners[i] = raw < 0 ? ~raw : raw;
      }
      index = corners;
      vertexCount = cpCount;
    } else {
      stage('split');
      polygonOfCorner = new Uint32Array(pvi.length);
      {
        let p = 0;
        for (let k = 0; k < pvi.length; k++) {
          polygonOfCorner[k] = p;
          if (pvi[k] < 0) p++;
        }
      }
      const normalLayer = await layer('normal');
      const uvLayer = await layer('uv');
      const colorLayer = await layer('color');
      const table = new CornerTable(Math.min(corners.length, pvi.length));
      const cpv = new Uint32Array(pvi.length);
      const cov = new Uint32Array(pvi.length);
      const vertexOfCorner = new Int32Array(pvi.length).fill(-1);
      for (let i = 0; i < corners.length; i++) {
        const k = corners[i];
        let vtx = vertexOfCorner[k];
        if (vtx < 0) {
          const raw = pvi[k];
          const v = raw < 0 ? ~raw : raw;
          const p = polygonOfCorner[k];
          const r = table.lookup(
            v,
            normalLayer ? sourceOf(normalLayer, k, p, v) : 0,
            uvLayer ? sourceOf(uvLayer, k, p, v) : 0,
            colorLayer ? sourceOf(colorLayer, k, p, v) : 0,
          );
          vtx = r < 0 ? ~r : r;
          if (r < 0) {
            cpv[vtx] = v;
            cov[vtx] = k;
          }
          vertexOfCorner[k] = vtx;
        }
        corners[i] = vtx;
      }
      index = corners;
      vertexCount = table.size;
      cpOfVertex = cpv.subarray(0, vertexCount);
      cornerOfVertex = cov.subarray(0, vertexCount);
    }
  }

  // --- positions ------------------------------------------------------------
  stage('positions');
  const position = new Float32Array(vertexCount * 3);
  if (cpOfVertex) {
    for (let i = 0; i < vertexCount; i++) {
      const s = cpOfVertex[i] * 3;
      position[i * 3] = cp[s] - origin[0];
      position[i * 3 + 1] = cp[s + 1] - origin[1];
      position[i * 3 + 2] = cp[s + 2] - origin[2];
    }
  } else {
    for (let i = 0; i < vertexCount * 3; i += 3) {
      position[i] = cp[i] - origin[0];
      position[i + 1] = cp[i + 1] - origin[1];
      position[i + 2] = cp[i + 2] - origin[2];
    }
  }
  cp = new Float64Array(0); // release the control points

  // attribute source of a vertex: fast path → its control point; split path → the corner that created it
  const attrSource = (l: Layer, vtx: number): number => {
    if (!cornerOfVertex) return sourceOf(l, 0, 0, vtx);
    const k = cornerOfVertex[vtx];
    return sourceOf(l, k, polygonOfCorner![k], cpOfVertex![vtx]);
  };

  // --- normals --------------------------------------------------------------
  stage('normals');
  let normal: Float32Array<ArrayBuffer> | null = null;
  let fileNormals = false;
  {
    const l = await layer('normal');
    if (l) {
      const src = toFloat64(l.data);
      const count = Math.floor(src.length / 3);
      normal = new Float32Array(vertexCount * 3);
      const nm = geometric ? new Matrix3().getNormalMatrix(geometric).elements : null;
      for (let v = 0; v < vertexCount; v++) {
        const s = attrSource(l, v);
        if (s < 0 || s >= count) continue;
        let x = src[s * 3];
        let y = src[s * 3 + 1];
        let z = src[s * 3 + 2];
        if (nm) {
          const tx = nm[0] * x + nm[3] * y + nm[6] * z;
          const ty = nm[1] * x + nm[4] * y + nm[7] * z;
          const tz = nm[2] * x + nm[5] * y + nm[8] * z;
          const len = Math.hypot(tx, ty, tz) || 1;
          x = tx / len;
          y = ty / len;
          z = tz / len;
        }
        normal[v * 3] = x;
        normal[v * 3 + 1] = y;
        normal[v * 3 + 2] = z;
      }
      fileNormals = true;
    }
    release('normal');
  }

  // --- colours --------------------------------------------------------------
  stage('colors');
  let color: Uint16Array<ArrayBuffer> | null = null;
  {
    const l = await layer('color');
    if (l) {
      const src = toFloat64(l.data);
      const count = Math.floor(src.length / 4);
      color = new Uint16Array(vertexCount * 4);
      let allWhite = true;
      for (let v = 0; v < vertexCount; v++) {
        const s = attrSource(l, v);
        const o = v * 4;
        if (s < 0 || s >= count) {
          color[o] = color[o + 1] = color[o + 2] = color[o + 3] = 65535;
          continue;
        }
        const r = src[s * 4];
        const g = src[s * 4 + 1];
        const b = src[s * 4 + 2];
        const a = src[s * 4 + 3];
        if (allWhite && (r < 0.999 || g < 0.999 || b < 0.999 || a < 0.999)) allWhite = false;
        color[o] = srgbToLinear16(r);
        color[o + 1] = srgbToLinear16(g);
        color[o + 2] = srgbToLinear16(b);
        color[o + 3] = alpha16(a);
      }
      if (allWhite) color = null;
    }
    release('color');
  }

  // --- uvs ------------------------------------------------------------------
  let uv: Float32Array<ArrayBuffer> | null = null;
  {
    const l = await layer('uv');
    if (l) {
      const src = toFloat64(l.data);
      const count = Math.floor(src.length / 2);
      uv = new Float32Array(vertexCount * 2);
      for (let v = 0; v < vertexCount; v++) {
        const s = attrSource(l, v);
        if (s < 0 || s >= count) continue;
        uv[v * 2] = src[s * 2];
        uv[v * 2 + 1] = src[s * 2 + 1];
      }
    }
    release('uv');
  }

  // --- material groups (counting sort of the triangles by material slot) ------------
  stage('groups');
  let groups: MeshGroup[] = [{ start: 0, count: index.length, material: singleMaterial }];
  if (polygonMaterial && polygonOfTriangle) {
    const triMat = new Uint32Array(triangleCount);
    let maxMat = 0;
    for (let t = 0; t < triangleCount; t++) {
      const m = Math.max(0, polygonMaterial[polygonOfTriangle[t]]);
      triMat[t] = m;
      if (m > maxMat) maxMat = m;
    }
    const counts = new Uint32Array(maxMat + 1);
    for (let t = 0; t < triangleCount; t++) counts[triMat[t]]++;
    const offsets = new Uint32Array(maxMat + 1);
    groups = [];
    let at = 0;
    for (let m = 0; m <= maxMat; m++) {
      offsets[m] = at;
      if (counts[m]) groups.push({ start: at * 3, count: counts[m] * 3, material: m });
      at += counts[m];
    }
    const sorted = new Uint32Array(index.length);
    for (let t = 0; t < triangleCount; t++) {
      const o = offsets[triMat[t]]++ * 3;
      sorted[o] = index[t * 3];
      sorted[o + 1] = index[t * 3 + 1];
      sorted[o + 2] = index[t * 3 + 2];
    }
    index = sorted;
  }

  // --- area, volume and missing normals ---------------------------------------
  stage('metrics');
  const { area, volume } = surfaceMetrics(position, index);
  if (!normal) normal = vertexNormals(position, index);

  return {
    geometryId: id,
    name,
    position,
    origin,
    normal,
    color,
    uv,
    index,
    weld: cpOfVertex && sharesControlPoints(cpOfVertex, cpCount) ? cpOfVertex.slice() : null,
    groups,
    min,
    max,
    area,
    volume,
    fileNormals,
    stats: { controlPoints: cpCount, vertices: vertexCount, polygons: polygonCount, triangles: triangleCount, degenerate, ngons },
    warnings,
  };
}

/** Some control point has more than one vertex. */
function sharesControlPoints(cpOfVertex: Uint32Array, cpCount: number): boolean {
  const seen = new Uint8Array(cpCount);
  for (let i = 0; i < cpOfVertex.length; i++) {
    if (seen[cpOfVertex[i]]) return true;
    seen[cpOfVertex[i]] = 1;
  }
  return false;
}

/** Each vertex's share of the surface: a third of the area of every triangle it is a corner of. */
export function vertexAreas(position: ArrayLike<number>, index: ArrayLike<number>): Float32Array<ArrayBuffer> {
  const out = new Float32Array(position.length / 3);
  for (let t = 0; t + 2 < index.length; t += 3) {
    const a = index[t];
    const b = index[t + 1];
    const c = index[t + 2];
    const ux = position[b * 3] - position[a * 3];
    const uy = position[b * 3 + 1] - position[a * 3 + 1];
    const uz = position[b * 3 + 2] - position[a * 3 + 2];
    const vx = position[c * 3] - position[a * 3];
    const vy = position[c * 3 + 1] - position[a * 3 + 1];
    const vz = position[c * 3 + 2] - position[a * 3 + 2];
    const x = uy * vz - uz * vy;
    const y = uz * vx - ux * vz;
    const z = ux * vy - uy * vx;
    const third = Math.sqrt(x * x + y * y + z * z) / 6;
    out[a] += third;
    out[b] += third;
    out[c] += third;
  }
  return out;
}

/** Surface area and signed volume (against the local origin; meaningful for closed meshes) of a triangle mesh. */
export function surfaceMetrics(position: ArrayLike<number>, index: ArrayLike<number>): { area: number; volume: number } {
  let area = 0;
  let volume = 0;
  for (let t = 0; t + 2 < index.length; t += 3) {
    const ia = index[t] * 3;
    const ib = index[t + 1] * 3;
    const ic = index[t + 2] * 3;
    const ax = position[ia];
    const ay = position[ia + 1];
    const az = position[ia + 2];
    const ux = position[ib] - ax;
    const uy = position[ib + 1] - ay;
    const uz = position[ib + 2] - az;
    const vx = position[ic] - ax;
    const vy = position[ic + 1] - ay;
    const vz = position[ic + 2] - az;
    const cx = uy * vz - uz * vy;
    const cy = uz * vx - ux * vz;
    const cz = ux * vy - uy * vx;
    area += Math.sqrt(cx * cx + cy * cy + cz * cz);
    // a·(b×c) = a·(u×v) for b = a+u, c = a+v
    volume += ax * cx + ay * cy + az * cz;
  }
  return { area: area / 2, volume: volume / 6 };
}

/** Area-weighted vertex normals. */
export function vertexNormals(position: ArrayLike<number>, index: ArrayLike<number>): Float32Array<ArrayBuffer> {
  const acc = new Float32Array(position.length);
  for (let t = 0; t + 2 < index.length; t += 3) {
    const ia = index[t] * 3;
    const ib = index[t + 1] * 3;
    const ic = index[t + 2] * 3;
    const ux = position[ib] - position[ia];
    const uy = position[ib + 1] - position[ia + 1];
    const uz = position[ib + 2] - position[ia + 2];
    const vx = position[ic] - position[ia];
    const vy = position[ic + 1] - position[ia + 1];
    const vz = position[ic + 2] - position[ia + 2];
    const cx = uy * vz - uz * vy;
    const cy = uz * vx - ux * vz;
    const cz = ux * vy - uy * vx;
    acc[ia] += cx;
    acc[ia + 1] += cy;
    acc[ia + 2] += cz;
    acc[ib] += cx;
    acc[ib + 1] += cy;
    acc[ib + 2] += cz;
    acc[ic] += cx;
    acc[ic + 1] += cy;
    acc[ic + 2] += cz;
  }
  for (let i = 0; i < acc.length; i += 3) {
    const len = Math.hypot(acc[i], acc[i + 1], acc[i + 2]) || 1;
    acc[i] /= len;
    acc[i + 1] /= len;
    acc[i + 2] /= len;
  }
  return acc;
}
