import { BATCH, GENERATOR, linear16ToSrgb8, partColor, totalTriangles, totalVertices, Transform, type ExportJob, type ExportOutput } from './common';

/**
 * Wavefront OBJ (text): `v x y z r g b` with vertex colours (sRGB 0..1, the common extension), `vn` normals, `vt`
 * texture coordinates, one `o` per part. `decimals`: digits after the point for coordinates.
 */
export function writeObj(job: ExportJob, decimals: number): ExportOutput {
  // rough size: ~11 bytes per number
  const vertices = totalVertices(job);
  const perVertex = 30 + (job.colors ? 18 : 0) + (job.parts.every((p) => p.normal) ? 26 : 0) + (job.parts.every((p) => p.uv) ? 18 : 0);
  return { size: vertices * perVertex + totalTriangles(job) * 32, chunks: chunks(job, decimals) };
}

function* chunks(job: ExportJob, decimals: number): Generator<Uint8Array<ArrayBuffer>> {
  const enc = new TextEncoder();
  const scale = Math.pow(10, decimals);
  const num = (x: number) => String(Math.round(x * scale) / scale);
  const unit = (x: number) => String(Math.round(x * 10000) / 10000);
  yield enc.encode(`# ${GENERATOR}（FBX Viewer）导出，单位：${job.unit}\n# ${totalVertices(job)} vertices, ${totalTriangles(job)} triangles\n`);
  const pts = new Float32Array(BATCH * 3);
  const nor = new Float32Array(BATCH * 3);
  const lines: string[] = [];
  const flush = () => {
    const out = enc.encode(lines.join('\n') + '\n');
    lines.length = 0;
    return out;
  };
  // OBJ numbers v, vn and vt separately, from 1
  let baseV = 1;
  let baseN = 1;
  let baseT = 1;
  for (const part of job.parts) {
    const tf = new Transform(part.matrix);
    const n = part.position.length / 3;
    const colors = job.colors;
    const fallback = partColor(job, part).map((c) => unit(c / 255)).join(' ');
    const normals = !!part.normal;
    const uvs = !!part.uv;
    lines.push(`o ${(part.name || 'mesh').replace(/\s+/g, '_')}`);
    for (let v0 = 0; v0 < n; v0 += BATCH) {
      const v1 = Math.min(n, v0 + BATCH);
      tf.points(part.position, v0, v1, pts);
      for (let v = v0, k = 0; v < v1; v++, k += 3) {
        let line = `v ${num(pts[k])} ${num(pts[k + 1])} ${num(pts[k + 2])}`;
        if (colors) {
          const c = part.color;
          line += c ? ` ${unit(linear16ToSrgb8(c[v * 4]) / 255)} ${unit(linear16ToSrgb8(c[v * 4 + 1]) / 255)} ${unit(linear16ToSrgb8(c[v * 4 + 2]) / 255)}` : ` ${fallback}`;
        }
        lines.push(line);
      }
      yield flush();
    }
    if (normals) {
      for (let v0 = 0; v0 < n; v0 += BATCH) {
        const v1 = Math.min(n, v0 + BATCH);
        tf.normals(part.normal!, v0, v1, nor);
        for (let k = 0; k < (v1 - v0) * 3; k += 3) lines.push(`vn ${unit(nor[k])} ${unit(nor[k + 1])} ${unit(nor[k + 2])}`);
        yield flush();
      }
    }
    if (uvs) {
      const uv = part.uv!;
      for (let v0 = 0; v0 < n; v0 += BATCH) {
        const v1 = Math.min(n, v0 + BATCH);
        for (let v = v0; v < v1; v++) lines.push(`vt ${unit(uv[v * 2])} ${unit(uv[v * 2 + 1])}`);
        yield flush();
      }
    }
    const idx = part.index;
    const count = idx.length / 3;
    const [bv, bn, bt] = [baseV, baseN, baseT];
    const corner =
      normals && uvs
        ? (i: number) => `${bv + i}/${bt + i}/${bn + i}`
        : normals
          ? (i: number) => `${bv + i}//${bn + i}`
          : uvs
            ? (i: number) => `${bv + i}/${bt + i}`
            : (i: number) => String(bv + i);
    for (let t0 = 0; t0 < count; t0 += BATCH) {
      const t1 = Math.min(count, t0 + BATCH);
      for (let t = t0; t < t1; t++) {
        const a = idx[t * 3];
        const b = idx[t * 3 + (tf.flip ? 2 : 1)];
        const c = idx[t * 3 + (tf.flip ? 1 : 2)];
        lines.push(`f ${corner(a)} ${corner(b)} ${corner(c)}`);
      }
      yield flush();
    }
    baseV += n;
    if (normals) baseN += n;
    if (uvs) baseT += n;
  }
}
