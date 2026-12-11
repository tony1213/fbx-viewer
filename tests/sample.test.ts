import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BufferAttribute, BufferGeometry, Plane, Vector3 } from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { uniqueEdges } from '../src/core/analysis/edges';
import { slice, sliceMetrics } from '../src/core/analysis/slice';
import { buildBvh } from '../src/core/bvh';
import type { MeshData } from '../src/core/fbx/geometry';
import { importFbx, type ImportProgress } from '../src/core/fbx/import';
import { buildProxy } from '../src/core/lod';
import { guessUnit } from '../src/core/units';

/**
 * Acceptance on a real file: FBX_SAMPLE=/path/model.fbx npm test.
 * For the reference sculpt 脸皮1201-C.fbx (ZBrush, 342 MB) the exact counts and bounds are checked as well.
 */
const SAMPLE = process.env.FBX_SAMPLE;
const REFERENCE = '脸皮1201-C.fbx';

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(0)} MB`;

describe.skipIf(!SAMPLE)('real file (FBX_SAMPLE)', () => {
  let mesh: MeshData | null = null;

  it('imports the sample', async () => {
    const buf = readFileSync(SAMPLE!);
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) as Uint8Array<ArrayBuffer>;
    const t0 = performance.now();
    let peak = 0;
    const stages: string[] = [];
    const result = await importFbx(bytes, (p: ImportProgress) => {
      peak = Math.max(peak, process.memoryUsage().arrayBuffers);
      stages.push(`${p.stage}${p.detail ? `:${p.detail}` : ''}@${((performance.now() - t0) / 1000).toFixed(2)}s`);
    });
    const ms = performance.now() - t0;
    const mem = process.memoryUsage();
    console.log(
      `${basename(SAMPLE!)}: ${mb(bytes.length)}, ${result.stats.vertices.toLocaleString()} vertices, ${result.stats.triangles.toLocaleString()} triangles in ${(ms / 1000).toFixed(1)} s` +
        ` (parse ${result.stats.parseMs.toFixed(0)} ms, geometry ${result.stats.geometryMs.toFixed(0)} ms); rss ${mb(mem.rss)}, array buffers peak ${mb(peak)}`,
    );
    console.log(stages.join('  '));

    expect(result.meshes.length).toBeGreaterThan(0);
    mesh = result.meshes.reduce((a, b) => (b.stats.triangles > a.stats.triangles ? b : a));
    for (const m of result.meshes) {
      expect(m.index.length % 3).toBe(0);
      expect(m.position.length).toBe(m.stats.vertices * 3);
      let maxIndex = 0;
      for (let i = 0; i < m.index.length; i++) if (m.index[i] > maxIndex) maxIndex = m.index[i];
      expect(maxIndex).toBeLessThan(m.stats.vertices);
    }

    if (basename(SAMPLE!) === REFERENCE) {
      const [m] = result.meshes;
      expect(result.version).toBe(7500);
      expect(result.application).toBe('ZBrush');
      expect(result.stats.vertices).toBe(5_843_920);
      expect(result.stats.triangles).toBe(11_694_199);
      expect(result.meshes.length).toBe(1);
      expect(m.color).not.toBeNull();
      expect(m.fileNormals).toBe(true);
      expect(m.min[0]).toBeCloseTo(-86.559, 2);
      expect(m.min[1]).toBeCloseTo(37.152, 2);
      expect(m.min[2]).toBeCloseTo(-100.729, 2);
      expect(m.max[0]).toBeCloseTo(86.56, 2);
      expect(m.max[1]).toBeCloseTo(252.608, 2);
      expect(m.max[2]).toBeCloseTo(82.261, 2);
      // the user confirmed the sculpt is in millimetres although the file says centimetres
      const unit = guessUnit(result.global, result.application);
      expect(unit.mmPerUnit).toBe(1);
      expect(unit.source).toBe('zbrush');
      expect(result.stats.cameras).toBe(2);
      expect(result.unsupported).toEqual([]);
    }
  });

  it('builds the interaction proxy, BVH and wireframe edges of the largest mesh', async () => {
    const m = mesh!;
    const vertexCount = m.position.length / 3;
    const time = async <T>(label: string, f: () => T | Promise<T>): Promise<T> => {
      const t = performance.now();
      const r = await f();
      console.log(`${label}: ${((performance.now() - t) / 1000).toFixed(2)} s, rss ${mb(process.memoryUsage().rss)}`);
      return r;
    };
    const proxy = await time('proxy (simplifySloppy)', () => buildProxy(m.position, m.index, m.groups, 600_000));
    const proxyTris = proxy.index.length / 3;
    console.log(`proxy: ${proxyTris.toLocaleString()} triangles`);
    expect(proxyTris).toBeGreaterThan(300_000);
    expect(proxyTris).toBeLessThanOrEqual(m.index.length / 3);
    const edges = await time('wireframe edges', () => uniqueEdges(m.index, vertexCount, true));
    let border = 0;
    let nonManifold = 0;
    for (let i = 0; i < edges.count; i++) {
      if (edges.uses![i] === 1) border++;
      else if (edges.uses![i] > 2) nonManifold++;
    }
    console.log(`edges: ${edges.count.toLocaleString()} (border ${border.toLocaleString()}, non-manifold ${nonManifold.toLocaleString()})`);
    if (basename(SAMPLE!) === REFERENCE) expect(edges.count).toBe(17_536_530); // the file's own Edges array
    const bvh = await time('BVH (indirect)', () => buildBvh(m.position, m.index));
    console.log(`bvh: ${mb(bvh.roots.reduce((s, r) => s + r.byteLength, 0))} nodes, ${mb(bvh.indirect.byteLength)} indirect`);
    expect(bvh.indirect.length).toBe(m.index.length / 3);

    // plane cuts, as the section view and the surface tape measure do them
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(m.position, 3));
    geometry.setIndex(new BufferAttribute(m.index, 1));
    const meshBvh = MeshBVH.deserialize({ version: 1, roots: bvh.roots, index: null, indirectBuffer: bvh.indirect } as never, geometry, { setIndex: false });
    const size = [0, 1, 2].map((k) => m.max[k] - m.min[k]);
    for (const [axis, normal] of [
      ['X', new Vector3(1, 0, 0)],
      ['Y', new Vector3(0, 1, 0)],
      ['Z', new Vector3(0, 0, 1)],
    ] as const) {
      const k = axis === 'X' ? 0 : axis === 'Y' ? 1 : 2;
      // positions are stored relative to m.origin
      const mid = (m.min[k] + m.max[k]) / 2 - m.origin[k];
      for (const at of [0.35, 0.5, 0.65]) {
        const plane = new Plane(normal, -(mid + (at - 0.5) * size[k]));
        const t = performance.now();
        const s = slice(meshBvh, m.position, m.index, plane);
        const cut = performance.now() - t;
        const r = sliceMetrics(s, plane.normal);
        console.log(
          `slice ${axis} @${at}: ${(s.segments.length / 2).toLocaleString()} segments in ${cut.toFixed(0)} ms (+${(performance.now() - t - cut).toFixed(0)} ms metrics); ` +
            `perimeter ${r.perimeter.toFixed(1)}, area ${r.area.toFixed(0)}, loops ${r.loops}, closed ${r.closed}`,
        );
        expect(s.segments.length).toBeGreaterThan(0);
      }
    }
  });
});
