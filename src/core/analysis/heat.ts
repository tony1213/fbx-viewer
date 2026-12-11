/** Per-vertex values shown as a heat map (thickness, deviation): shared helpers. */

/** a vertex without a value (no opposite wall found, farther than the search reaches); exact in float32 */
export const NO_VALUE = 2 ** 100;

/** false for NO_VALUE and NaN */
export const hasValue = (v: number): boolean => v < 1e29 && v > -1e29;

export interface HeatStats {
  /** vertices with a value / without */
  count: number;
  missing: number;
  min: number;
  max: number;
  mean: number;
  /** mean of |v| and root mean square (for signed values) */
  meanAbs: number;
  rms: number;
  /** 2nd, 50th and 98th percentile */
  p02: number;
  p50: number;
  p98: number;
}

export function heatStats(values: Float32Array): HeatStats {
  let count = 0;
  for (let i = 0; i < values.length; i++) if (hasValue(values[i])) count++;
  const sorted = new Float32Array(count);
  let sum = 0;
  let sumAbs = 0;
  let sumSq = 0;
  let k = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!hasValue(v)) continue;
    sorted[k++] = v;
    sum += v;
    sumAbs += Math.abs(v);
    sumSq += v * v;
  }
  sorted.sort();
  const at = (q: number) => (count ? sorted[Math.min(count - 1, Math.max(0, Math.round(q * (count - 1))))] : 0);
  return {
    count,
    missing: values.length - count,
    min: count ? sorted[0] : 0,
    max: count ? sorted[count - 1] : 0,
    mean: count ? sum / count : 0,
    meanAbs: count ? sumAbs / count : 0,
    rms: count ? Math.sqrt(sumSq / count) : 0,
    p02: at(0.02),
    p50: at(0.5),
    p98: at(0.98),
  };
}

/** Counts of values in `bins` equal steps over [lo, hi] (values outside go to the end bins). */
export function histogram(values: Float32Array, lo: number, hi: number, bins: number): Uint32Array {
  const out = new Uint32Array(bins);
  const scale = hi > lo ? bins / (hi - lo) : 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!hasValue(v)) continue;
    const b = Math.floor((v - lo) * scale);
    out[b < 0 ? 0 : b >= bins ? bins - 1 : b]++;
  }
  return out;
}

/** neighbours kept per vertex by `despeckle` (the usual vertex has 6) */
const SLOTS = 8;

/**
 * Removes isolated spikes from per-vertex values: a value (or a missing one) is replaced by the median of its
 * neighbours when they agree with each other, it stands apart from them and no more than one of them is like it.
 * A pore the ray slipped out through or a stray sheet inside the wall makes such a spike; a real feature does not:
 * a thin rim has neighbours like it along the rim, a step in thickness has them on its side.
 *
 * `index`: the triangles over the vertices the values belong to. `spread`: how closely the neighbours must agree
 * (median absolute deviation over their median).
 */
export function despeckle(values: Float32Array, index: Uint32Array, spread = 0.2): { values: Float32Array; changed: number } {
  const n = values.length;
  const nb = new Uint32Array(n * SLOTS);
  const count = new Uint8Array(n);
  const link = (v: number, u: number) => {
    const c = count[v];
    const at = v * SLOTS;
    for (let j = 0; j < c; j++) if (nb[at + j] === u) return;
    if (c < SLOTS) {
      nb[at + c] = u;
      count[v] = c + 1;
    }
  };
  for (let i = 0; i + 2 < index.length; i += 3) {
    const a = index[i];
    const b = index[i + 1];
    const c = index[i + 2];
    link(a, b);
    link(a, c);
    link(b, a);
    link(b, c);
    link(c, a);
    link(c, b);
  }
  const out = values.slice();
  const buf = new Float64Array(SLOTS);
  const dev = new Float64Array(SLOTS);
  const median = (a: Float64Array, k: number) => {
    const s = a.subarray(0, k).sort();
    return k % 2 ? s[k >> 1] : (s[k / 2 - 1] + s[k / 2]) / 2;
  };
  let changed = 0;
  for (let v = 0; v < n; v++) {
    let k = 0;
    for (let j = 0; j < count[v]; j++) {
      const x = values[nb[v * SLOTS + j]];
      if (hasValue(x)) buf[k++] = x;
    }
    // too few neighbours to say what is usual here
    if (k < 3) continue;
    const x = values[v];
    let alike = 0;
    if (hasValue(x)) for (let j = 0; j < k; j++) if (Math.abs(buf[j] - x) <= 0.3 * Math.abs(x)) alike++;
    if (alike >= 2) continue;
    const med = median(buf, k);
    for (let j = 0; j < k; j++) dev[j] = Math.abs(buf[j] - med);
    const mad = median(dev, k);
    const scale = Math.max(Math.abs(med), 1e-12);
    if (mad > spread * scale) continue;
    if (hasValue(x) && (Math.abs(x - med) <= 0.3 * scale || Math.abs(x - med) <= 4 * mad)) continue;
    out[v] = med;
    changed++;
  }
  return { values: out, changed };
}
