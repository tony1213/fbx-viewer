import { MeshoptSimplifier, type SimplifierFlags } from 'meshoptimizer';
import type { MeshData, MeshGroup } from '../fbx/geometry';

/**
 * Material groups bigger than this are simplified in slabs, each on its own with the edges it shares with other slabs
 * locked: the slabs run in parallel, and each needs a fraction of the memory (meshoptimizer takes ~110 bytes per
 * triangle: 1.3 GB in one go for an 11.7 million-triangle sculpt). A last pass over the joined result then frees the
 * locked seams and spreads the triangles over the whole mesh.
 */
export const CHUNK_TRIANGLES = 1_500_000;
/** weight of each colour channel (0..1) against the position error (meshoptimizer scales the mesh to a unit box) */
const COLOR_WEIGHT = 0.5;
/** histogram resolution for cutting a group into slabs of equal triangle counts */
const SLAB_BINS = 4096;
/**
 * Slabs of a group that gets a final pass keep at least this many triangles per locked seam vertex: with too few,
 * meshoptimizer collapses the slab's inside onto its seams (a big deviation that the final pass cannot undo).
 */
const SEAM_TRIANGLES = 3;
/** large enough to never stop before the triangle target (errors are absolute, in mesh units) */
const NO_ERROR_LIMIT = 1e9;

export interface SimplifyOptions {
  /** triangles wanted for the whole mesh */
  targetTriangles: number;
  /** colour edges (lips, brows, paint strokes) steer the simplification as well; about half again as slow */
  keepColors: boolean;
  /** open borders stay exactly where they are */
  lockBorder: boolean;
  /** triangles per slab (tests make it small) */
  chunkTriangles?: number;
}

/** One piece to simplify: compact vertices of some triangles of one material group. */
export interface SimplifyChunk {
  group: number;
  /** mesh vertex of each chunk vertex */
  vertices: Uint32Array<ArrayBuffer>;
  position: Float32Array<ArrayBuffer>;
  index: Uint32Array<ArrayBuffer>;
  /** 1 where the vertex is shared with another chunk or material group: it must not move */
  lock: Uint8Array<ArrayBuffer> | null;
  /** linear RGB of each vertex, when colours steer the simplification */
  color: Float32Array<ArrayBuffer> | null;
  targetTriangles: number;
  lockBorder: boolean;
}

export interface ChunkResult {
  /** triangles over the mesh's vertices */
  index: Uint32Array<ArrayBuffer>;
  /** largest deviation from the chunk's surface, in mesh units */
  error: number;
}

export interface SimplifyResult {
  /** triangles over the mesh's vertices, grouped like the input */
  index: Uint32Array<ArrayBuffer>;
  groups: MeshGroup[];
  /** an upper estimate of the largest deviation from the original surface, in mesh units */
  error: number;
}

export const chunkTransfer = (c: SimplifyChunk): ArrayBuffer[] =>
  [c.vertices, c.position, c.index, c.lock, c.color].filter((a): a is NonNullable<typeof a> => !!a).map((a) => a.buffer);

/** Simplifies one chunk (meshoptimizer, in whichever thread calls it). */
export async function simplifyChunk(c: SimplifyChunk): Promise<ChunkResult> {
  await MeshoptSimplifier.ready;
  const target = Math.min(c.index.length, Math.max(3, Math.round(c.targetTriangles) * 3));
  let local = c.index;
  let error = 0;
  if (target < c.index.length) {
    // light regularization: far fewer needle triangles and folds on noisy (sculpted, scanned) surfaces for ~20% more error
    const flags: SimplifierFlags[] = ['ErrorAbsolute', 'RegularizeLight'];
    if (c.lockBorder) flags.push('LockBorder');
    const attributes = c.color ?? new Float32Array(0);
    const weights = c.color ? [COLOR_WEIGHT, COLOR_WEIGHT, COLOR_WEIGHT] : [];
    [local, error] = MeshoptSimplifier.simplifyWithAttributes(c.index, c.position, 3, attributes, c.color ? 3 : 0, weights, c.lock, target, NO_ERROR_LIMIT, flags) as [
      Uint32Array<ArrayBuffer>,
      number,
    ];
  }
  const out = new Uint32Array(local.length);
  for (let i = 0; i < local.length; i++) out[i] = c.vertices[local[i]];
  return { index: out, error };
}

type MeshArrays = Pick<MeshData, 'position' | 'index' | 'groups' | 'weld' | 'color'>;

interface Plan {
  count: number;
  groupOf: Uint32Array;
  /** triangles of each chunk */
  sizes: Uint32Array;
  chunk(i: number): SimplifyChunk;
  /** a group's joined chunk results as one chunk, locked only where it meets other material groups */
  joined(group: number, index: Uint32Array, target: number): SimplifyChunk;
  finalPass: boolean;
  groupTargets: number[];
}

function plan(mesh: MeshArrays, opts: SimplifyOptions): Plan {
  const { position, index, groups, weld } = mesh;
  const total = index.length / 3;
  const vertexCount = position.length / 3;
  const ratio = Math.min(1, Math.max(1, Math.round(opts.targetTriangles)) / Math.max(1, total));
  const perChunk = opts.chunkTriangles ?? CHUNK_TRIANGLES;
  const slabs = groups.map((g) => Math.min(255, Math.max(1, Math.ceil(g.count / 3 / perChunk))));
  // slabs keep their seams at full density: a last pass evens them out unless the target is close to the original
  const finalPass = slabs.some((k) => k > 1) && ratio < 0.25;
  const groupTargets = groups.map((g) => Math.max(1, Math.round((g.count / 3) * ratio)));
  // groups simplified in slabs first go to twice their target, the final pass takes them the rest of the way
  const factor = slabs.map((k) => (finalPass && k > 1 ? 2 : 1));

  // chunk of every triangle: the slabs of group 0, then those of group 1, … Slabs run across the longest extent of
  // the mesh and hold equal triangle counts (histogram of the triangles' centres)
  const count = slabs.reduce((a, b) => a + b, 0);
  const chunkOf = count <= 0xffff ? new Uint16Array(total) : new Uint32Array(total);
  const groupOfChunk: number[] = [];
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < position.length; i += 3) {
    for (let a = 0; a < 3; a++) {
      const v = position[i + a];
      if (v < lo[a]) lo[a] = v;
      if (v > hi[a]) hi[a] = v;
    }
  }
  const axis = [0, 1, 2].reduce((best, a) => (hi[a] - lo[a] > hi[best] - lo[best] ? a : best), 0);
  // the sum of the three corners: 3 × the centre
  const scale = (SLAB_BINS - 1) / Math.max(1e-30, 3 * (hi[axis] - lo[axis]));
  const offset = 3 * lo[axis];
  const bins = slabs.some((k) => k > 1) ? new Uint16Array(total) : null;
  groups.forEach((g, gi) => {
    const t0 = g.start / 3;
    const t1 = (g.start + g.count) / 3;
    const base = groupOfChunk.length;
    const k = slabs[gi];
    for (let s = 0; s < k; s++) groupOfChunk.push(gi);
    if (k === 1 || !bins) {
      chunkOf.fill(base, t0, t1);
      return;
    }
    const hist = new Uint32Array(SLAB_BINS);
    for (let t = t0; t < t1; t++) {
      const sum = position[index[t * 3] * 3 + axis] + position[index[t * 3 + 1] * 3 + axis] + position[index[t * 3 + 2] * 3 + axis];
      const b = Math.min(SLAB_BINS - 1, Math.max(0, Math.floor((sum - offset) * scale)));
      bins[t] = b;
      hist[b]++;
    }
    const slabOfBin = new Uint8Array(SLAB_BINS);
    let acc = 0;
    for (let b = 0; b < SLAB_BINS; b++) {
      slabOfBin[b] = Math.min(k - 1, Math.floor((acc * k) / (t1 - t0)));
      acc += hist[b];
    }
    for (let t = t0; t < t1; t++) chunkOf[t] = base + slabOfBin[bins[t]];
  });

  // ids that make split vertices one (weld), so that seams of UVs or hard edges are not torn open between chunks
  let idCount = vertexCount;
  if (weld) for (let i = 0; i < weld.length; i++) if (weld[i] >= idCount) idCount = weld[i] + 1;
  const id = weld ? (v: number) => weld[v] : (v: number) => v;
  // owner chunk / group of every id; −2 where several share it
  const owner = new Int32Array(idCount).fill(-1);
  const groupOwner = groups.length > 1 ? new Int32Array(idCount).fill(-1) : null;
  const share = (arr: Int32Array, w: number, c: number) => {
    const o = arr[w];
    if (o === -1) arr[w] = c;
    else if (o !== c) arr[w] = -2;
  };
  const sizes = new Uint32Array(count);
  for (let t = 0; t < total; t++) {
    const c = chunkOf[t];
    sizes[c]++;
    for (let j = 0; j < 3; j++) {
      const w = id(index[t * 3 + j]);
      share(owner, w, c);
      if (groupOwner) share(groupOwner, w, groupOfChunk[c]);
    }
  }
  // triangles ordered by chunk
  const offsets = new Uint32Array(count + 1);
  for (let c = 0; c < count; c++) offsets[c + 1] = offsets[c] + sizes[c];
  const order = new Uint32Array(total);
  const fill = offsets.slice(0, count);
  for (let t = 0; t < total; t++) order[fill[chunkOf[t]]++] = t;

  const remap = new Int32Array(vertexCount).fill(-1);
  const groupTris = groups.map((g) => g.count / 3);

  /** compact chunk over the triangles `tri(0..n)` (triangle numbers, or rows of `joinedIndex`) */
  const build = (group: number, n: number, corner: (i: number) => number, locked: (w: number) => boolean, target: number, seamTriangles = 0): SimplifyChunk => {
    const local = new Uint32Array(n * 3);
    const verts = new Uint32Array(Math.min(vertexCount, n * 3));
    let nv = 0;
    for (let i = 0; i < n * 3; i++) {
      const v = corner(i);
      let r = remap[v];
      if (r < 0) {
        r = remap[v] = nv;
        verts[nv++] = v;
      }
      local[i] = r;
    }
    for (let r = 0; r < nv; r++) remap[verts[r]] = -1;
    const vertices = verts.slice(0, nv);
    const pos = new Float32Array(nv * 3);
    let lockedCount = 0;
    const lock = new Uint8Array(nv);
    for (let r = 0; r < nv; r++) {
      const v = vertices[r];
      pos[r * 3] = position[v * 3];
      pos[r * 3 + 1] = position[v * 3 + 1];
      pos[r * 3 + 2] = position[v * 3 + 2];
      if (locked(id(v))) {
        lock[r] = 1;
        lockedCount++;
      }
    }
    let color: Float32Array<ArrayBuffer> | null = null;
    if (opts.keepColors && mesh.color) {
      const src = mesh.color;
      color = new Float32Array(nv * 3);
      for (let r = 0; r < nv; r++) for (let k = 0; k < 3; k++) color[r * 3 + k] = src[vertices[r] * 4 + k] / 65535;
    }
    const targetTriangles = Math.min(n, Math.max(target, lockedCount * seamTriangles));
    return {
      group,
      vertices,
      position: pos,
      index: local,
      lock: lockedCount ? lock : null,
      color,
      targetTriangles,
      lockBorder: opts.lockBorder,
    };
  };

  return {
    count,
    groupOf: Uint32Array.from(groupOfChunk),
    sizes,
    finalPass,
    groupTargets,
    chunk(c) {
      const start = offsets[c];
      const n = sizes[c];
      const g = groupOfChunk[c];
      const target = Math.max(1, Math.round((groupTargets[g] * factor[g] * n) / groupTris[g]));
      return build(
        g,
        n,
        (i) => index[order[start + Math.floor(i / 3)] * 3 + (i % 3)],
        (w) => owner[w] === -2,
        target,
        factor[g] > 1 ? SEAM_TRIANGLES : 0,
      );
    },
    joined(group, joinedIndex, target) {
      return build(
        group,
        joinedIndex.length / 3,
        (i) => joinedIndex[i],
        (w) => !!groupOwner && groupOwner[w] === -2,
        target,
      );
    },
  };
}

/**
 * Simplifies a mesh to about `opts.targetTriangles` triangles, keeping its vertices (the result refers to them).
 * `run` simplifies one chunk: in workers for the app (up to `concurrency` at once), inline in tests.
 */
export async function simplifyMesh(
  mesh: MeshArrays,
  opts: SimplifyOptions,
  run: (c: SimplifyChunk) => Promise<ChunkResult> = simplifyChunk,
  concurrency = 1,
  onProgress?: (p: number) => void,
): Promise<SimplifyResult> {
  const p = plan(mesh, opts);
  const total = mesh.index.length / 3;
  // work ~ input triangles; the final pass starts from about twice the target
  const finalWork = p.finalPass ? 2 * p.groupTargets.reduce((a, b) => a + b, 0) : 0;
  let done = 0;
  // pieces take seconds each: in between, progress follows the time they are expected to take
  const running = new Map<number, { start: number; work: number }>();
  let msPerTriangle = 0;
  const estimate = () => {
    const now = performance.now();
    let w = done;
    // until the first piece is back: measured on an 11th-gen laptop (4 pieces at once)
    const rate = msPerTriangle || (opts.keepColors ? 4e-3 : 2.5e-3);
    for (const r of running.values()) w += r.work * Math.min(0.95, (now - r.start) / (rate * r.work));
    return w / (total + finalWork);
  };
  const timer = onProgress ? setInterval(() => onProgress(estimate()), 250) : null;
  const runTimed = async (key: number, work: number, c: SimplifyChunk): Promise<ChunkResult> => {
    const start = performance.now();
    running.set(key, { start, work });
    try {
      const r = await run(c);
      const rate = (performance.now() - start) / Math.max(1, work);
      msPerTriangle = msPerTriangle ? (msPerTriangle + rate) / 2 : rate;
      done += work;
      return r;
    } finally {
      running.delete(key);
    }
  };
  try {
    return await finish();
  } finally {
    if (timer) clearInterval(timer);
  }

  async function finish(): Promise<SimplifyResult> {
    const results: ChunkResult[] = new Array(p.count);
    let next = 0;
    let failed = false;
    const lane = async () => {
      while (next < p.count && !failed) {
        const c = next++;
        try {
          results[c] = await runTimed(c, p.sizes[c], p.chunk(c));
        } catch (e) {
          failed = true;
          throw e;
        }
        onProgress?.(estimate());
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, p.count)) }, lane));

    const parts: Uint32Array[] = [];
    const groups: MeshGroup[] = [];
    let error = 0;
    let at = 0;
    for (let g = 0; g < mesh.groups.length; g++) {
      const mine = results.filter((_, c) => p.groupOf[c] === g);
      let chunkError = 0;
      for (const r of mine) chunkError = Math.max(chunkError, r.error);
      let joined = concat(mine.map((r) => r.index));
      let groupError = chunkError;
      if (p.finalPass && mine.length > 1) {
        const r = await runTimed(-1 - g, joined.length / 3, p.joined(g, joined, p.groupTargets[g]));
        onProgress?.(estimate());
        joined = r.index;
        // deviations of the two passes can add up
        groupError = chunkError + r.error;
      }
      error = Math.max(error, groupError);
      parts.push(joined);
      groups.push({
        start: at,
        count: joined.length,
        material: mesh.groups[g].material,
      });
      at += joined.length;
    }
    return { index: concat(parts), groups, error };
  }
}

function concat(parts: Uint32Array[]): Uint32Array<ArrayBuffer> {
  const out = new Uint32Array(parts.reduce((s, a) => s + a.length, 0));
  let at = 0;
  for (const a of parts) {
    out.set(a, at);
    at += a.length;
  }
  return out;
}
