import { ascii, BATCH, totalTriangles, Transform, type ExportJob, type ExportOutput } from './common';

/** Binary STL: triangles only (no colours), facet normals from the triangles. */
export function writeStl(job: ExportJob): ExportOutput {
  const triangles = totalTriangles(job);
  return { size: 84 + 50 * triangles, chunks: chunks(job, triangles) };
}

function* chunks(job: ExportJob, triangles: number): Generator<Uint8Array<ArrayBuffer>> {
  const head = new Uint8Array(84);
  const text = ascii(`binary STL by FBX Viewer, unit: ${job.unit}`).slice(0, 80);
  for (let i = 0; i < text.length; i++) head[i] = text.charCodeAt(i);
  new DataView(head.buffer).setUint32(80, triangles, true);
  yield head;
  for (const part of job.parts) {
    const tf = new Transform(part.matrix);
    const n = part.position.length / 3;
    const pts = new Float32Array(n * 3);
    tf.points(part.position, 0, n, pts);
    const idx = part.index;
    const count = idx.length / 3;
    for (let t0 = 0; t0 < count; t0 += BATCH) {
      const t1 = Math.min(count, t0 + BATCH);
      const buf = new ArrayBuffer((t1 - t0) * 50);
      const dv = new DataView(buf);
      let o = 0;
      for (let t = t0; t < t1; t++) {
        const a = idx[t * 3] * 3;
        const b = idx[t * 3 + (tf.flip ? 2 : 1)] * 3;
        const c = idx[t * 3 + (tf.flip ? 1 : 2)] * 3;
        const ux = pts[b] - pts[a];
        const uy = pts[b + 1] - pts[a + 1];
        const uz = pts[b + 2] - pts[a + 2];
        const vx = pts[c] - pts[a];
        const vy = pts[c + 1] - pts[a + 1];
        const vz = pts[c + 2] - pts[a + 2];
        let nx = uy * vz - uz * vy;
        let ny = uz * vx - ux * vz;
        let nz = ux * vy - uy * vx;
        const len = Math.hypot(nx, ny, nz) || 1;
        nx /= len;
        ny /= len;
        nz /= len;
        dv.setFloat32(o, nx, true);
        dv.setFloat32(o + 4, ny, true);
        dv.setFloat32(o + 8, nz, true);
        o += 12;
        for (const v of [a, b, c]) {
          dv.setFloat32(o, pts[v], true);
          dv.setFloat32(o + 4, pts[v + 1], true);
          dv.setFloat32(o + 8, pts[v + 2], true);
          o += 12;
        }
        dv.setUint16(o, 0, true);
        o += 2;
      }
      yield new Uint8Array(buf);
    }
  }
}
