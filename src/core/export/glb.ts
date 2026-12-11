import { BATCH, GENERATOR, srgbToLinear, Transform, type ExportJob, type ExportOutput } from './common';

const ARRAY_BUFFER = 34962;
const ELEMENT_ARRAY_BUFFER = 34963;
const FLOAT = 5126;
const UNSIGNED_SHORT = 5123;
const UNSIGNED_INT = 5125;

const pad4 = (n: number) => (n + 3) & ~3;

/** Image type from the bytes: glTF takes PNG and JPEG only. */
function imageMime(b: Uint8Array): string | null {
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  return null;
}

interface View {
  byteLength: number;
  target?: number;
  write: () => Generator<Uint8Array<ArrayBuffer>>;
}

/**
 * Binary glTF 2.0. Part matrices must already give metres with +Y up. One node and mesh per part, one primitive per
 * material group; vertex colours as COLOR_0 (linear, normalized 16-bit); base colour textures when PNG / JPEG.
 * Two passes over the positions: bounds first (the JSON comes before the data), then the data.
 */
export function writeGlb(job: ExportJob): ExportOutput {
  const views: View[] = [];
  const accessors: object[] = [];
  const meshes: object[] = [];
  const nodes: object[] = [];
  const addView = (v: View) => views.push(v) - 1;
  const pts = new Float32Array(BATCH * 3);
  const nor = new Float32Array(BATCH * 3);

  for (const part of job.parts) {
    const tf = new Transform(part.matrix);
    const n = part.position.length / 3;
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let v0 = 0; v0 < n; v0 += BATCH) {
      const v1 = Math.min(n, v0 + BATCH);
      tf.points(part.position, v0, v1, pts);
      for (let k = 0; k < (v1 - v0) * 3; k++) {
        const a = k % 3;
        if (pts[k] < min[a]) min[a] = pts[k];
        if (pts[k] > max[a]) max[a] = pts[k];
      }
    }
    const attributes: Record<string, number> = {};
    const batches = function* (stride: number, fill: (v0: number, v1: number, out: DataView) => void) {
      for (let v0 = 0; v0 < n; v0 += BATCH) {
        const v1 = Math.min(n, v0 + BATCH);
        const buf = new ArrayBuffer((v1 - v0) * stride);
        fill(v0, v1, new DataView(buf));
        yield new Uint8Array(buf);
      }
    };
    const floats = (src: Float32Array, k: number) => (v0: number, v1: number, out: DataView) => {
      for (let i = 0; i < (v1 - v0) * k; i++) out.setFloat32(i * 4, src[i], true);
    };
    let view = addView({
      byteLength: n * 12,
      target: ARRAY_BUFFER,
      write: () =>
        batches(12, (v0, v1, out) => {
          tf.points(part.position, v0, v1, pts);
          floats(pts, 3)(v0, v1, out);
        }),
    });
    attributes.POSITION = accessors.push({ bufferView: view, componentType: FLOAT, count: n, type: 'VEC3', min, max }) - 1;
    if (part.normal) {
      const src = part.normal;
      view = addView({
        byteLength: n * 12,
        target: ARRAY_BUFFER,
        write: () =>
          batches(12, (v0, v1, out) => {
            tf.normals(src, v0, v1, nor);
            floats(nor, 3)(v0, v1, out);
          }),
      });
      attributes.NORMAL = accessors.push({ bufferView: view, componentType: FLOAT, count: n, type: 'VEC3' }) - 1;
    }
    if (part.color && job.colors) {
      const src = part.color;
      view = addView({
        byteLength: n * 8,
        target: ARRAY_BUFFER,
        write: () =>
          batches(8, (v0, v1, out) => {
            for (let i = 0; i < (v1 - v0) * 4; i++) out.setUint16(i * 2, src[v0 * 4 + i], true);
          }),
      });
      attributes.COLOR_0 = accessors.push({ bufferView: view, componentType: UNSIGNED_SHORT, normalized: true, count: n, type: 'VEC4' }) - 1;
    }
    if (part.uv) {
      const src = part.uv;
      view = addView({
        byteLength: n * 8,
        target: ARRAY_BUFFER,
        write: () =>
          batches(8, (v0, v1, out) => {
            // glTF puts (0, 0) at the image's top left, FBX at its bottom left
            for (let v = v0, o = 0; v < v1; v++, o += 8) {
              out.setFloat32(o, src[v * 2], true);
              out.setFloat32(o + 4, 1 - src[v * 2 + 1], true);
            }
          }),
      });
      attributes.TEXCOORD_0 = accessors.push({ bufferView: view, componentType: FLOAT, count: n, type: 'VEC2' }) - 1;
    }
    const idx = part.index;
    const indexView = addView({
      byteLength: idx.length * 4,
      target: ELEMENT_ARRAY_BUFFER,
      write: function* () {
        for (let i0 = 0; i0 < idx.length; i0 += BATCH * 3) {
          const i1 = Math.min(idx.length, i0 + BATCH * 3);
          const buf = new ArrayBuffer((i1 - i0) * 4);
          const out = new DataView(buf);
          for (let i = i0, o = 0; i < i1; i += 3, o += 12) {
            out.setUint32(o, idx[i], true);
            out.setUint32(o + 4, idx[i + (tf.flip ? 2 : 1)], true);
            out.setUint32(o + 8, idx[i + (tf.flip ? 1 : 2)], true);
          }
          yield new Uint8Array(buf);
        }
      },
    });
    const primitives = part.groups
      .filter((g) => g.count > 0)
      .map((g) => ({
        attributes,
        indices: accessors.push({ bufferView: indexView, byteOffset: g.start * 4, componentType: UNSIGNED_INT, count: g.count, type: 'SCALAR' }) - 1,
        material: g.material >= 0 && g.material < job.materials.length ? g.material : undefined,
        mode: 4,
      }));
    nodes.push({ name: part.name || undefined, mesh: meshes.push({ name: part.name || undefined, primitives }) - 1 });
  }

  const images: object[] = [];
  const textures: object[] = [];
  const materials = job.materials.map((m) => {
    let baseColorTexture: { index: number } | undefined;
    const mime = m.texture ? imageMime(m.texture) : null;
    if (m.texture && mime) {
      const bytes = m.texture;
      const view = addView({
        byteLength: bytes.length,
        write: function* () {
          yield new Uint8Array(bytes);
        },
      });
      baseColorTexture = { index: textures.push({ source: images.push({ bufferView: view, mimeType: mime }) - 1, sampler: 0 }) - 1 };
    }
    return {
      name: m.name || undefined,
      pbrMetallicRoughness: {
        baseColorFactor: [srgbToLinear(m.color[0]), srgbToLinear(m.color[1]), srgbToLinear(m.color[2]), m.opacity],
        baseColorTexture,
        metallicFactor: 0,
        roughnessFactor: 0.7,
      },
      alphaMode: m.opacity < 1 ? 'BLEND' : undefined,
    };
  });

  let offset = 0;
  const bufferViews = views.map((v) => {
    const out = { buffer: 0, byteOffset: offset, byteLength: v.byteLength, target: v.target };
    offset = pad4(offset + v.byteLength);
    return out;
  });
  const binLength = offset;
  const gltf = {
    asset: { version: '2.0', generator: `${GENERATOR}（FBX Viewer）` },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes,
    accessors,
    bufferViews,
    buffers: [{ byteLength: binLength }],
    materials: materials.length ? materials : undefined,
    textures: textures.length ? textures : undefined,
    images: images.length ? images : undefined,
    samplers: textures.length ? [{}] : undefined,
  };
  let json = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonLength = pad4(json.length);
  if (jsonLength !== json.length) {
    const padded = new Uint8Array(jsonLength).fill(0x20);
    padded.set(json);
    json = padded;
  }
  const total = 12 + 8 + jsonLength + 8 + binLength;
  return { size: total, chunks: chunks(json, views, binLength, total) };
}

function* chunks(json: Uint8Array<ArrayBuffer>, views: View[], binLength: number, total: number): Generator<Uint8Array<ArrayBuffer>> {
  const head = new ArrayBuffer(20);
  const dv = new DataView(head);
  dv.setUint32(0, 0x46546c67, true); // glTF
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, json.length, true);
  dv.setUint32(16, 0x4e4f534a, true); // JSON
  yield new Uint8Array(head);
  yield json;
  const binHead = new ArrayBuffer(8);
  new DataView(binHead).setUint32(0, binLength, true);
  new DataView(binHead).setUint32(4, 0x004e4942, true); // BIN
  yield new Uint8Array(binHead);
  for (const v of views) {
    let written = 0;
    for (const c of v.write()) {
      written += c.length;
      yield c;
    }
    if (written !== v.byteLength) throw new Error(`GLB 写入长度不符：${written} ≠ ${v.byteLength}`);
    const pad = pad4(v.byteLength) - v.byteLength;
    if (pad) yield new Uint8Array(pad);
  }
}
