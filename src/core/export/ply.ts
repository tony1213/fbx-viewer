import { ascii, BATCH, linear16ToSrgb8, partColor, totalTriangles, totalVertices, Transform, type ExportJob, type ExportOutput } from './common';

/**
 * Binary little-endian PLY: float positions, normals when every part has them, 8-bit sRGB colours (vertex colours,
 * or the material colour for parts without), int triangle lists.
 */
export function writePly(job: ExportJob): ExportOutput {
  const vertices = totalVertices(job);
  const triangles = totalTriangles(job);
  const normals = job.parts.every((p) => p.normal);
  const colors = job.colors;
  const header = [
    'ply',
    'format binary_little_endian 1.0',
    `comment exported by FBX Viewer, unit: ${ascii(job.unit)}`,
    ...job.parts.map((p) => `comment part ${ascii(p.name || 'mesh')}: ${p.position.length / 3} vertices`),
    `element vertex ${vertices}`,
    'property float x',
    'property float y',
    'property float z',
    ...(normals ? ['property float nx', 'property float ny', 'property float nz'] : []),
    ...(colors ? ['property uchar red', 'property uchar green', 'property uchar blue'] : []),
    `element face ${triangles}`,
    'property list uchar int vertex_indices',
    'end_header',
    '',
  ].join('\n');
  const head = new TextEncoder().encode(header);
  const stride = 12 + (normals ? 12 : 0) + (colors ? 3 : 0);
  return { size: head.length + vertices * stride + triangles * 13, chunks: chunks(job, head, stride, normals, colors) };
}

function* chunks(job: ExportJob, head: Uint8Array<ArrayBuffer>, stride: number, normals: boolean, colors: boolean): Generator<Uint8Array<ArrayBuffer>> {
  yield head;
  const pts = new Float32Array(BATCH * 3);
  const nor = new Float32Array(BATCH * 3);
  for (const part of job.parts) {
    const tf = new Transform(part.matrix);
    const n = part.position.length / 3;
    const fallback = partColor(job, part);
    for (let v0 = 0; v0 < n; v0 += BATCH) {
      const v1 = Math.min(n, v0 + BATCH);
      tf.points(part.position, v0, v1, pts);
      if (normals) tf.normals(part.normal!, v0, v1, nor);
      const buf = new ArrayBuffer((v1 - v0) * stride);
      const dv = new DataView(buf);
      const bytes = new Uint8Array(buf);
      let o = 0;
      for (let v = v0, k = 0; v < v1; v++, k += 3) {
        dv.setFloat32(o, pts[k], true);
        dv.setFloat32(o + 4, pts[k + 1], true);
        dv.setFloat32(o + 8, pts[k + 2], true);
        o += 12;
        if (normals) {
          dv.setFloat32(o, nor[k], true);
          dv.setFloat32(o + 4, nor[k + 1], true);
          dv.setFloat32(o + 8, nor[k + 2], true);
          o += 12;
        }
        if (colors) {
          const c = part.color;
          if (c) {
            bytes[o] = linear16ToSrgb8(c[v * 4]);
            bytes[o + 1] = linear16ToSrgb8(c[v * 4 + 1]);
            bytes[o + 2] = linear16ToSrgb8(c[v * 4 + 2]);
          } else bytes.set(fallback, o);
          o += 3;
        }
      }
      yield bytes;
    }
  }
  let base = 0;
  for (const part of job.parts) {
    const flip = new Transform(part.matrix).flip;
    const idx = part.index;
    const count = idx.length / 3;
    for (let t0 = 0; t0 < count; t0 += BATCH) {
      const t1 = Math.min(count, t0 + BATCH);
      const buf = new ArrayBuffer((t1 - t0) * 13);
      const dv = new DataView(buf);
      let o = 0;
      for (let t = t0; t < t1; t++) {
        dv.setUint8(o, 3);
        dv.setInt32(o + 1, base + idx[t * 3], true);
        dv.setInt32(o + 5, base + idx[t * 3 + (flip ? 2 : 1)], true);
        dv.setInt32(o + 9, base + idx[t * 3 + (flip ? 1 : 2)], true);
        o += 13;
      }
      yield new Uint8Array(buf);
    }
    base += part.position.length / 3;
  }
}
