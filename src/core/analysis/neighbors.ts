/**
 * Neighbourhoods of mesh vertices: points binned in a uniform grid (cells in a hash table, so a fine grid over a
 * large model costs only the cells its surface touches) and packed in cell order, visited cell by cell. Curvature
 * and the smoothed normals of the draft analysis are fitted to these neighbourhoods.
 */

/** Open-addressing hash table from integer cell coordinates to consecutive cell numbers; grows as needed. */
export class CellTable {
  private keys: Int32Array;
  private cells: Int32Array;
  private mask: number;
  /** cell coordinates by cell number (x, y, z) */
  coords: Int32Array;
  size = 0;

  constructor(expected = 1024) {
    let n = 1024;
    while (n < expected * 2) n *= 2;
    this.keys = new Int32Array(n * 3);
    this.cells = new Int32Array(n).fill(-1);
    this.mask = n - 1;
    this.coords = new Int32Array(Math.max(16, expected) * 3);
  }

  private static hash(x: number, y: number, z: number): number {
    let h = Math.imul(x, 0x8da6b343) ^ Math.imul(y, 0xd8163841) ^ Math.imul(z, 0xcb1ab31f);
    h ^= h >>> 16;
    h = Math.imul(h, 0x7feb352d);
    return h ^ (h >>> 15);
  }

  /** The cell's number, or −1. */
  get(x: number, y: number, z: number): number {
    const keys = this.keys;
    const cells = this.cells;
    const mask = this.mask;
    for (let s = CellTable.hash(x, y, z) & mask; ; s = (s + 1) & mask) {
      const c = cells[s];
      if (c < 0) return -1;
      if (keys[s * 3] === x && keys[s * 3 + 1] === y && keys[s * 3 + 2] === z) return c;
    }
  }

  /** The cell's number; a cell not there yet gets the next one (the size before). */
  add(x: number, y: number, z: number): number {
    if ((this.size + 1) * 2 > this.cells.length) this.grow();
    const keys = this.keys;
    const cells = this.cells;
    const mask = this.mask;
    let s = CellTable.hash(x, y, z) & mask;
    for (; cells[s] >= 0; s = (s + 1) & mask) if (keys[s * 3] === x && keys[s * 3 + 1] === y && keys[s * 3 + 2] === z) return cells[s];
    const c = this.size++;
    cells[s] = c;
    keys[s * 3] = x;
    keys[s * 3 + 1] = y;
    keys[s * 3 + 2] = z;
    if (c * 3 + 3 > this.coords.length) {
      const grown = new Int32Array(this.coords.length * 2);
      grown.set(this.coords);
      this.coords = grown;
    }
    this.coords[c * 3] = x;
    this.coords[c * 3 + 1] = y;
    this.coords[c * 3 + 2] = z;
    return c;
  }

  private grow(): void {
    const oldKeys = this.keys;
    const oldCells = this.cells;
    const n = oldCells.length * 2;
    const keys = new Int32Array(n * 3);
    const cells = new Int32Array(n).fill(-1);
    const mask = n - 1;
    for (let s = 0; s < oldCells.length; s++) {
      const c = oldCells[s];
      if (c < 0) continue;
      const x = oldKeys[s * 3];
      const y = oldKeys[s * 3 + 1];
      const z = oldKeys[s * 3 + 2];
      let t = CellTable.hash(x, y, z) & mask;
      while (cells[t] >= 0) t = (t + 1) & mask;
      cells[t] = c;
      keys[t * 3] = x;
      keys[t * 3 + 1] = y;
      keys[t * 3 + 2] = z;
    }
    this.keys = keys;
    this.cells = cells;
    this.mask = mask;
  }
}

/** Packed samples: x, y, z, nx, ny, nz (unit normal) each. */
export const NB_STRIDE = 6;

/**
 * Grid cells per neighbourhood radius: the 5 × 5 × 5 cells around a query's cell hold its neighbourhood, a box 2.5
 * radii wide (cells one radius wide would need 3 × 3 × 3, a box 3 radii wide: 70% more samples to look at).
 */
const REACH = 2;

/**
 * Cell keys: one number per cell, increasing in (z, y, x) order. Rows (and slices) are padded with REACH unused keys
 * on each side, so the keys within ±REACH of a cell's are the cells of its own row, and adding a row offset never
 * lands in another slice. Keys are exact integers in a double (a grid 200,000 cells a side would overflow them).
 */
class KeySpace {
  readonly nx: number;
  readonly ny: number;

  /** `cells`: cells along x and y (cell coordinates 0 … cells − 1) */
  constructor(cellsX: number, cellsY: number) {
    this.nx = cellsX + 2 * REACH;
    this.ny = cellsY + 2 * REACH;
  }

  key(x: number, y: number, z: number): number {
    return ((z + REACH) * this.ny + (y + REACH)) * this.nx + (x + REACH);
  }

  /** The cells of a table in key order: their keys, sorted, and per cell number its place in that order. */
  rank(table: CellTable): { keys: Float64Array; rank: Int32Array } {
    const n = table.size;
    const c = table.coords;
    const keys = new Float64Array(n);
    for (let i = 0; i < n; i++) keys[i] = this.key(c[i * 3], c[i * 3 + 1], c[i * 3 + 2]);
    keys.sort();
    const rank = new Int32Array(n);
    const { nx, ny } = this;
    for (let r = 0; r < n; r++) {
      const key = keys[r];
      const x = key % nx;
      const yz = (key - x) / nx;
      const y = yz % ny;
      rank[table.get(x - REACH, y - REACH, (yz - y) / ny - REACH)] = r;
    }
    return { keys, rank };
  }
}

/**
 * Samples (vertices with a normal) binned in a uniform grid and packed for fitting, NB_STRIDE floats each: those of a
 * cell together, the cells in key order. The cells of a row next to each other are then one stretch of `nb`, so a
 * neighbourhood is a few stretches, read in place: no copying per neighbourhood, and the fits read memory in order
 * (gathering scattered vertices for every neighbourhood cost far more than the fits themselves).
 */
export class PackedGrid {
  readonly nb: Float32Array;
  /** the cells' keys, in order */
  readonly keys: Float64Array;
  /** per place in that order: where its samples start in `nb` (in samples); one more entry at the end */
  readonly start: Uint32Array;

  /** `ids`: the vertices to pack (all when null), binned in `frame`'s cells. */
  constructor(position: ArrayLike<number>, normal: ArrayLike<number>, ids: Uint32Array | null, readonly frame: GridFrame) {
    const n = ids ? ids.length : position.length / 3;
    const table = new CellTable(Math.max(1024, n >> 5));
    const cellOf = new Int32Array(n);
    let kept = 0;
    for (let k = 0; k < n; k++) {
      const v = (ids ? ids[k] : k) * 3;
      if (!(normal[v] * normal[v] + normal[v + 1] * normal[v + 1] + normal[v + 2] * normal[v + 2] > 0)) {
        cellOf[k] = -1;
        continue;
      }
      cellOf[k] = table.add(frame.cx(position[v]), frame.cy(position[v + 1]), frame.cz(position[v + 2]));
      kept++;
    }
    const { keys, rank } = frame.space.rank(table);
    const start = new Uint32Array(table.size + 1);
    for (let k = 0; k < n; k++) if (cellOf[k] >= 0) start[rank[cellOf[k]] + 1]++;
    for (let r = 0; r < table.size; r++) start[r + 1] += start[r];
    const fill = start.slice(0, table.size);
    const nb = new Float32Array(kept * NB_STRIDE);
    for (let k = 0; k < n; k++) {
      if (cellOf[k] < 0) continue;
      const v = (ids ? ids[k] : k) * 3;
      const o = fill[rank[cellOf[k]]]++ * NB_STRIDE;
      const nx = normal[v];
      const ny = normal[v + 1];
      const nz = normal[v + 2];
      const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
      nb[o] = position[v];
      nb[o + 1] = position[v + 1];
      nb[o + 2] = position[v + 2];
      nb[o + 3] = nx / len;
      nb[o + 4] = ny / len;
      nb[o + 5] = nz / len;
    }
    this.nb = nb;
    this.keys = keys;
    this.start = start;
  }
}

/** A grid over a mesh's box: cells `cell` wide from its low corner, and their keys. */
export class GridFrame {
  readonly space: KeySpace;
  private readonly inv: number;
  private readonly ox: number;
  private readonly oy: number;
  private readonly oz: number;

  constructor(position: ArrayLike<number>, readonly cell: number) {
    const [lo, hi] = bounds(position);
    this.inv = 1 / cell;
    [this.ox, this.oy, this.oz] = lo;
    this.space = new KeySpace(this.cx(hi[0]) + 1, this.cy(hi[1]) + 1);
  }

  cx(x: number): number {
    return Math.floor((x - this.ox) * this.inv);
  }
  cy(y: number): number {
    return Math.floor((y - this.oy) * this.inv);
  }
  cz(z: number): number {
    return Math.floor((z - this.oz) * this.inv);
  }
}

/** Corners of the box around the vertices. */
function bounds(position: ArrayLike<number>): [[number, number, number], [number, number, number]] {
  const lo: [number, number, number] = [Infinity, Infinity, Infinity];
  const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < position.length; i += 3) {
    for (let a = 0; a < 3; a++) {
      const v = position[i + a];
      if (v < lo[a]) lo[a] = v;
      if (v > hi[a]) hi[a] = v;
    }
  }
  if (!Number.isFinite(lo[0])) return [[0, 0, 0], [0, 0, 0]];
  return [lo, hi];
}

/** Smallest corner of the box around the vertices. */
export function lowCorner(position: ArrayLike<number>): [number, number, number] {
  let x = Infinity;
  let y = Infinity;
  let z = Infinity;
  for (let i = 0; i < position.length; i += 3) {
    if (position[i] < x) x = position[i];
    if (position[i + 1] < y) y = position[i + 1];
    if (position[i + 2] < z) z = position[i + 2];
  }
  return Number.isFinite(x) ? [x, y, z] : [0, 0, 0];
}

/**
 * About one vertex per `spacing`-wide cell for each way the surface faces there (the octant of its normal), so both
 * walls of a thin shell keep theirs: the samples a large neighbourhood is gathered from. `pool`: the vertices to pick
 * from (all when null), such as the samples at a finer spacing.
 */
export function sampleVertices(
  position: ArrayLike<number>,
  normal: ArrayLike<number>,
  spacing: number,
  origin: readonly [number, number, number],
  pool: Uint32Array | null = null,
): Uint32Array {
  const n = pool ? pool.length : position.length / 3;
  const inv = 1 / spacing;
  const table = new CellTable(Math.max(1024, n >> 4));
  const out = new Uint32Array(n);
  let kept = 0;
  for (let k = 0; k < n; k++) {
    const v = pool ? pool[k] : k;
    const i = v * 3;
    const oct = (normal[i] < 0 ? 1 : 0) | (normal[i + 1] < 0 ? 2 : 0) | (normal[i + 2] < 0 ? 4 : 0);
    const x = Math.floor((position[i] - origin[0]) * inv);
    const y = Math.floor((position[i + 1] - origin[1]) * inv);
    const z = Math.floor((position[i + 2] - origin[2]) * inv) * 8 + oct;
    const size = table.size;
    if (table.add(x, y, z) === size) out[kept++] = v;
  }
  return out.slice(0, kept);
}

/**
 * Visits `queries` (vertex ids) cell by cell, in key order: `visit(q, nb, runs, nruns)` gets the samples around the
 * query's cell, `nruns` stretches [runs[2i], runs[2i + 1]) of `nb` (in samples): every sample within `radius` of the
 * query, and some farther. `samples`: the vertices neighbourhoods are made of (all when null).
 *
 * The stretches come without any lookup: the query cells go in key order, so for each row of cells around them the
 * keys wanted only move forward, and one pair of cursors per row walks the grid's sorted keys once in all.
 */
export function eachNeighbourhood(
  position: Float32Array,
  normal: Float32Array,
  queries: Uint32Array,
  samples: Uint32Array | null,
  radius: number,
  visit: (q: number, nb: Float32Array, runs: Int32Array, nruns: number) => void,
  onProgress?: (p: number) => void,
): void {
  const frame = new GridFrame(position, radius / REACH);
  const grid = new PackedGrid(position, normal, samples, frame);
  const qt = new CellTable(Math.max(1024, queries.length >> 4));
  const qcell = new Int32Array(queries.length);
  for (let q = 0; q < queries.length; q++) {
    const v = queries[q] * 3;
    qcell[q] = qt.add(frame.cx(position[v]), frame.cy(position[v + 1]), frame.cz(position[v + 2]));
  }
  const { keys: qkeys, rank: qrank } = frame.space.rank(qt);
  const qstart = new Uint32Array(qt.size + 1);
  for (let q = 0; q < queries.length; q++) qstart[qrank[qcell[q]] + 1]++;
  for (let r = 0; r < qt.size; r++) qstart[r + 1] += qstart[r];
  const fill = qstart.slice(0, qt.size);
  const qorder = new Uint32Array(queries.length);
  for (let q = 0; q < queries.length; q++) qorder[fill[qrank[qcell[q]]]++] = q;

  // per row of cells around a query cell (dy, dz): its key offset, and cursors into the grid's keys
  const rows = (2 * REACH + 1) ** 2;
  const offset = new Float64Array(rows);
  for (let dz = -REACH, i = 0; dz <= REACH; dz++) for (let dy = -REACH; dy <= REACH; dy++) offset[i++] = (dz * frame.space.ny + dy) * frame.space.nx;
  const from = new Int32Array(rows);
  const to = new Int32Array(rows);
  const { nb, keys, start } = grid;
  const cells = keys.length;
  const runs = new Int32Array(2 * rows);
  const step = Math.max(1, Math.floor(qt.size / 100));
  for (let r = 0; r < qt.size; r++) {
    const key = qkeys[r];
    let nruns = 0;
    for (let row = 0; row < rows; row++) {
      const low = key + offset[row] - REACH;
      const high = low + 2 * REACH;
      let a = from[row];
      while (a < cells && keys[a] < low) a++;
      from[row] = a;
      let b = to[row] > a ? to[row] : a;
      while (b < cells && keys[b] <= high) b++;
      to[row] = b;
      if (b > a) {
        runs[nruns * 2] = start[a];
        runs[nruns * 2 + 1] = start[b];
        nruns++;
      }
    }
    for (let k = qstart[r]; k < qstart[r + 1]; k++) visit(qorder[k], nb, runs, nruns);
    if (onProgress && r % step === 0) onProgress(r / qt.size);
  }
}

/** Mean edge length of the triangles (a sample of at most `limit` of them, spread over the mesh). */
export function meanEdge(position: ArrayLike<number>, index: ArrayLike<number>, limit = 100_000): number {
  const tris = Math.floor(index.length / 3);
  if (!tris) return 0;
  const step = Math.max(1, Math.floor(tris / limit));
  let sum = 0;
  let n = 0;
  for (let t = 0; t < tris; t += step) {
    for (let j = 0; j < 3; j++) {
      const a = index[t * 3 + j] * 3;
      const b = index[t * 3 + ((j + 1) % 3)] * 3;
      sum += Math.hypot(position[a] - position[b], position[a + 1] - position[b + 1], position[a + 2] - position[b + 2]);
      n++;
    }
  }
  return n ? sum / n : 0;
}
